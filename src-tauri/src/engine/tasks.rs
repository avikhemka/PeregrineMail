//! Tasks from the UI and Task deltas back to it (docs/engine-protocol.md §3.3-3.5, §4.2).
//!
//! - `task_from_json`: strict parse of a UI task (the overlay's `TaskPayload`) into the typed
//!   `protocol::Task`. Allowlisted classes and keys only, exact JSON types, `status:"local"`,
//!   exactly one of `threadIds` / `messageIds` (ChangeLabelsTask: `threadIds` only). Anything
//!   else is rejected here: a wrong-typed envelope field aborts the engine (§3.1), and a
//!   message-scoped task that also carries `threadIds` silently does nothing (§3.5).
//! - `task_updates`: every Task model in a persist / unpersist delta → `TaskUpdateEvent`
//!   (id, aid, __cls, status, error, undoPlacements). Error text is scrubbed.
//! - `RemoteTasks`: per-account set of tasks currently `remote`, so restarts can wait for
//!   them (above all a SendDraftTask, whose remote phase runs at most once).

use std::collections::{BTreeMap, HashMap};

use serde_json::{Map, Value};

use super::delta::{Delta, DeltaKind};
use super::protocol::{
    CategoryRef, Contact, DraftFile, DraftMessage, Placement, Task, TaskKind, TaskTarget,
};
use super::scrub::Scrubber;
use crate::types::{TaskError, TaskStatus, TaskUpdateEvent};

/// Task classes the UI may queue (M1/M2 triage actions, M2 drafts and sending).
pub const ALLOWED_CLASSES: &[&str] = &[
    "ChangeUnreadTask",
    "ChangeStarredTask",
    "ChangeFolderTask",
    "ChangeLabelsTask",
    "SyncbackDraftTask",
    "SendDraftTask",
    "DestroyDraftTask",
];

const DRAFT_KEYS: &[&str] = &[
    "__cls", "v", "aid", "id", "hMsgId", "subject", "body", "plaintext", "draft", "from", "to", "cc",
    "bcc", "replyTo", "files", "rthMsgId", "fwdMsgId", "threadId", "metadata", "hImportance",
];
const FILE_KEYS: &[&str] = &[
    "__cls", "id", "aid", "filename", "size", "contentType", "messageId", "contentId",
    "localFilename", "partId",
];

const ENVELOPE_KEYS: &[&str] = &[
    "__cls",
    "id",
    "aid",
    "status",
    "v",
    "metadata",
    "source",
    "canBeUndone",
    "isUndo",
];

type R<T> = Result<T, String>;

fn str_field(o: &Map<String, Value>, k: &str, what: &str) -> R<String> {
    match o.get(k) {
        Some(Value::String(s)) if !s.is_empty() => Ok(s.clone()),
        Some(Value::String(_)) => Err(format!("{what}.{k} is empty")),
        Some(_) => Err(format!("{what}.{k} must be a string")),
        None => Err(format!("{what}.{k} is missing")),
    }
}

fn opt_bool(o: &Map<String, Value>, k: &str) -> R<Option<bool>> {
    match o.get(k) {
        None => Ok(None),
        Some(Value::Bool(b)) => Ok(Some(*b)),
        Some(_) => Err(format!("{k} must be a boolean")),
    }
}

fn req_bool(o: &Map<String, Value>, k: &str) -> R<bool> {
    opt_bool(o, k)?.ok_or_else(|| format!("{k} is missing"))
}

fn id_list(v: &Value, k: &str) -> R<Vec<String>> {
    let Value::Array(a) = v else {
        return Err(format!("{k} must be an array of strings"));
    };
    let ids = a
        .iter()
        .map(|x| match x {
            Value::String(s) if !s.is_empty() => Ok(s.clone()),
            _ => Err(format!("{k} must contain non-empty strings")),
        })
        .collect::<R<Vec<_>>>()?;
    Ok(ids)
}

fn no_extra_keys(o: &Map<String, Value>, allowed: &[&str], what: &str) -> R<()> {
    match o.keys().find(|k| !allowed.contains(&k.as_str())) {
        Some(k) => Err(format!("{what}: unexpected key `{k}`")),
        None => Ok(()),
    }
}

fn target(o: &Map<String, Value>) -> R<TaskTarget> {
    match (o.get("threadIds"), o.get("messageIds")) {
        (Some(_), Some(_)) => {
            Err("task must carry exactly one of threadIds / messageIds, not both".into())
        }
        (Some(t), None) => Ok(TaskTarget::Threads(id_list(t, "threadIds")?)),
        (None, Some(m)) => Ok(TaskTarget::Messages(id_list(m, "messageIds")?)),
        (None, None) => Err("task needs threadIds or messageIds".into()),
    }
}

/// Folder (`role` optional → "") or Label (`role` required string).
fn category(v: &Value, cls: &'static str, what: &str) -> R<CategoryRef> {
    let Value::Object(o) = v else {
        return Err(format!("{what} must be an object"));
    };
    no_extra_keys(o, &["__cls", "id", "aid", "path", "role"], what)?;
    if o.get("__cls").and_then(Value::as_str) != Some(cls) {
        return Err(format!("{what}.__cls must be \"{cls}\""));
    }
    let path = match o.get("path") {
        Some(Value::String(s)) => s.clone(),
        _ => return Err(format!("{what}.path must be a string")),
    };
    let role = match o.get("role") {
        Some(Value::String(s)) => s.clone(),
        None if cls == "Folder" => String::new(),
        _ => return Err(format!("{what}.role must be a string (\"\" for none)")),
    };
    Ok(CategoryRef {
        cls,
        id: str_field(o, "id", what)?,
        aid: str_field(o, "aid", what)?,
        path,
        role,
    })
}

fn categories(o: &Map<String, Value>, k: &str) -> R<Vec<CategoryRef>> {
    match o.get(k) {
        Some(Value::Array(a)) => a.iter().map(|v| category(v, "Label", k)).collect(),
        Some(_) => Err(format!("{k} must be an array")),
        None => Err(format!("{k} is missing")),
    }
}

fn any_str(o: &Map<String, Value>, k: &str, what: &str) -> R<String> {
    match o.get(k) {
        Some(Value::String(s)) => Ok(s.clone()),
        Some(_) => Err(format!("{what}.{k} must be a string")),
        None => Err(format!("{what}.{k} is missing")),
    }
}

fn opt_str(o: &Map<String, Value>, k: &str, what: &str) -> R<Option<String>> {
    match o.get(k) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s.clone())),
        Some(_) => Err(format!("{what}.{k} must be a string or null")),
    }
}

fn contacts(o: &Map<String, Value>, k: &str) -> R<Vec<Contact>> {
    let a = match o.get(k) {
        None => return Ok(Vec::new()),
        Some(Value::Array(a)) => a,
        Some(_) => return Err(format!("draft.{k} must be an array")),
    };
    a.iter()
        .map(|c| {
            let Value::Object(co) = c else {
                return Err(format!("draft.{k} entries must be objects"));
            };
            no_extra_keys(co, &["name", "email"], k)?;
            Ok(Contact {
                name: opt_str(co, "name", k)?.unwrap_or_default(),
                email: str_field(co, "email", k)?,
            })
        })
        .collect()
}

fn draft_file(v: &Value) -> R<DraftFile> {
    let Value::Object(o) = v else {
        return Err("draft.files entries must be objects".into());
    };
    no_extra_keys(o, FILE_KEYS, "draft file")?;
    if o.get("__cls").and_then(Value::as_str) != Some("File") {
        return Err("draft file __cls must be \"File\"".into());
    }
    Ok(DraftFile {
        cls: "File",
        id: str_field(o, "id", "draft file")?,
        aid: str_field(o, "aid", "draft file")?,
        filename: str_field(o, "filename", "draft file")?,
        size: o
            .get("size")
            .and_then(|s| s.as_u64().or_else(|| s.as_f64().filter(|f| *f >= 0.0).map(|f| f as u64)))
            .ok_or("draft file size must be a non-negative number")?,
        content_type: opt_str(o, "contentType", "draft file")?
            .unwrap_or_else(|| "application/octet-stream".into()),
        message_id: opt_str(o, "messageId", "draft file")?,
        content_id: opt_str(o, "contentId", "draft file")?,
        local_filename: opt_str(o, "localFilename", "draft file")?,
        part_id: opt_str(o, "partId", "draft file")?,
    })
}

/// Strict parse of a draft `Message` JSON (SyncbackDraftTask / SendDraftTask `draft`).
pub fn draft_from_json(v: &Value) -> R<DraftMessage> {
    let Value::Object(o) = v else {
        return Err("draft must be an object".into());
    };
    no_extra_keys(o, DRAFT_KEYS, "draft")?;
    if o.get("__cls").is_some_and(|c| c.as_str() != Some("Message")) {
        return Err("draft.__cls must be \"Message\"".into());
    }
    if o.get("draft").is_some_and(|d| d.as_bool() != Some(true)) {
        return Err("draft.draft must be true".into());
    }
    if o.get("v").is_some_and(|v| v.as_u64().is_none()) {
        return Err("draft.v must be a non-negative integer".into());
    }
    if o.get("metadata")
        .is_some_and(|m| m.as_array().is_none_or(|a| !a.is_empty()))
    {
        return Err("draft.metadata must be []".into());
    }
    let files = match o.get("files") {
        None => Vec::new(),
        Some(Value::Array(a)) => a.iter().map(draft_file).collect::<R<Vec<_>>>()?,
        Some(_) => return Err("draft.files must be an array".into()),
    };
    Ok(DraftMessage {
        cls: "Message",
        v: 0,
        aid: str_field(o, "aid", "draft")?,
        id: match o.get("id") {
            None => None,
            Some(_) => Some(str_field(o, "id", "draft")?),
        },
        h_msg_id: str_field(o, "hMsgId", "draft")?,
        subject: any_str(o, "subject", "draft")?,
        body: any_str(o, "body", "draft")?,
        plaintext: req_bool(o, "plaintext")?,
        draft: true,
        from: contacts(o, "from")?,
        to: contacts(o, "to")?,
        cc: contacts(o, "cc")?,
        bcc: contacts(o, "bcc")?,
        reply_to: contacts(o, "replyTo")?,
        files,
        rth_msg_id: opt_str(o, "rthMsgId", "draft")?.filter(|s| !s.is_empty()),
        fwd_msg_id: opt_str(o, "fwdMsgId", "draft")?.filter(|s| !s.is_empty()),
        thread_id: opt_str(o, "threadId", "draft")?.unwrap_or_default(),
        metadata: Vec::new(),
        h_importance: opt_str(o, "hImportance", "draft")?,
    })
}

fn placements(v: &Value) -> R<BTreeMap<String, Vec<Placement>>> {
    let Value::Object(o) = v else {
        return Err("restorePlacements must be an object".into());
    };
    let mut out = BTreeMap::new();
    for (msg, list) in o {
        let Value::Array(a) = list else {
            return Err("restorePlacements values must be arrays".into());
        };
        let mut ps = Vec::with_capacity(a.len());
        for p in a {
            let Value::Object(po) = p else {
                return Err("restorePlacements entries must be objects".into());
            };
            no_extra_keys(po, &["folderId", "bits"], "restorePlacements entry")?;
            let bits = po
                .get("bits")
                .and_then(Value::as_u64)
                .filter(|b| *b <= 7)
                .ok_or("restorePlacements bits must be an integer 0..=7")?;
            ps.push(Placement {
                folder_id: str_field(po, "folderId", "restorePlacements entry")?,
                bits: bits as u32,
            });
        }
        out.insert(msg.clone(), ps);
    }
    Ok(out)
}

/// Parses and validates one UI task. Errors are human-readable and contain no task data
/// beyond key names.
pub fn task_from_json(v: &Value) -> R<Task> {
    let Value::Object(o) = v else {
        return Err("task must be a JSON object".into());
    };
    let cls = match o.get("__cls") {
        Some(Value::String(s)) => s.as_str(),
        _ => return Err("task.__cls must be a string".into()),
    };
    let Some(cls) = ALLOWED_CLASSES.iter().copied().find(|c| *c == cls) else {
        return Err(format!("task class `{cls}` is not allowed"));
    };
    let id = str_field(o, "id", "task")?;
    let aid = str_field(o, "aid", "task")?;
    if o.get("status").and_then(Value::as_str) != Some("local") {
        return Err("task.status must be \"local\"".into());
    }
    if o.get("v").is_some_and(|v| v.as_u64() != Some(0)) {
        return Err("task.v must be 0".into());
    }
    if o.get("metadata")
        .is_some_and(|m| m.as_array().is_none_or(|a| !a.is_empty()))
    {
        return Err("task.metadata must be []".into());
    }
    if o.get("source")
        .is_some_and(|s| s.as_str() != Some("peregrine"))
    {
        return Err("task.source must be \"peregrine\"".into());
    }
    let can_be_undone = opt_bool(o, "canBeUndone")?;
    let is_undo = opt_bool(o, "isUndo")?;

    let extra: &[&str] = match cls {
        "ChangeUnreadTask" => &["threadIds", "messageIds", "unread"],
        "ChangeStarredTask" => &["threadIds", "messageIds", "starred"],
        "ChangeFolderTask" => &[
            "threadIds",
            "messageIds",
            "folder",
            "sourceFolderIds",
            "restorePlacements",
        ],
        "SyncbackDraftTask" => &["headerMessageId", "draft"],
        "SendDraftTask" => &["headerMessageId", "draft", "perRecipientBodies", "silent"],
        "DestroyDraftTask" => &["messageIds"],
        // messageIds is rejected below with a specific message.
        _ => &["threadIds", "messageIds", "labelsToAdd", "labelsToRemove"],
    };
    let allowed: Vec<&str> = ENVELOPE_KEYS.iter().chain(extra).copied().collect();
    no_extra_keys(o, &allowed, cls)?;

    let kind = match cls {
        "ChangeUnreadTask" => TaskKind::ChangeUnreadTask {
            target: target(o)?,
            unread: req_bool(o, "unread")?,
        },
        "ChangeStarredTask" => TaskKind::ChangeStarredTask {
            target: target(o)?,
            starred: req_bool(o, "starred")?,
        },
        "ChangeFolderTask" => TaskKind::ChangeFolderTask {
            target: target(o)?,
            folder: category(
                o.get("folder")
                    .ok_or("ChangeFolderTask.folder is missing")?,
                "Folder",
                "folder",
            )?,
            source_folder_ids: match o.get("sourceFolderIds") {
                Some(v) => id_list(v, "sourceFolderIds")?,
                None => Vec::new(),
            },
            restore_placements: o.get("restorePlacements").map(placements).transpose()?,
        },
        "SyncbackDraftTask" => TaskKind::SyncbackDraftTask {
            header_message_id: str_field(o, "headerMessageId", "task")?,
            draft: draft_from_json(o.get("draft").ok_or("SyncbackDraftTask.draft is missing")?)?,
        },
        "SendDraftTask" => {
            if o.get("perRecipientBodies").is_some_and(|p| !p.is_null()) {
                return Err("SendDraftTask.perRecipientBodies must be null".into());
            }
            TaskKind::SendDraftTask {
                header_message_id: str_field(o, "headerMessageId", "task")?,
                draft: draft_from_json(o.get("draft").ok_or("SendDraftTask.draft is missing")?)?,
                per_recipient_bodies: None,
                silent: opt_bool(o, "silent")?.unwrap_or(false),
            }
        }
        "DestroyDraftTask" => TaskKind::DestroyDraftTask {
            message_ids: id_list(
                o.get("messageIds").ok_or("DestroyDraftTask.messageIds is missing")?,
                "messageIds",
            )?,
        },
        _ => {
            if o.contains_key("messageIds") {
                return Err("ChangeLabelsTask is thread-scoped: messageIds is not allowed".into());
            }
            TaskKind::ChangeLabelsTask {
                thread_ids: id_list(
                    o.get("threadIds")
                        .ok_or("ChangeLabelsTask.threadIds is missing")?,
                    "threadIds",
                )?,
                labels_to_add: categories(o, "labelsToAdd")?,
                labels_to_remove: categories(o, "labelsToRemove")?,
            }
        }
    };
    let task = Task {
        id,
        aid: aid.clone(),
        status: "local",
        v: 0,
        metadata: Vec::new(),
        source: "peregrine",
        can_be_undone,
        is_undo,
        kind,
    };
    task.validate(&aid).map_err(|e| e.to_string())?;
    Ok(task)
}

fn scrub_opt(v: Option<&Value>, scrub: &Scrubber) -> Option<String> {
    v.and_then(Value::as_str).map(|s| scrub.scrub(s))
}

fn task_error(v: &Value, scrub: &Scrubber) -> Option<TaskError> {
    match v {
        Value::Null => None,
        Value::Object(o) => Some(TaskError {
            what: scrub_opt(o.get("what"), scrub),
            key: scrub_opt(o.get("key"), scrub),
            debuginfo: scrub_opt(o.get("debuginfo"), scrub),
            retryable: o.get("retryable").and_then(Value::as_bool),
            offline: o.get("offline").and_then(Value::as_bool),
        }),
        // Unexpected shape: still report a failure, without echoing it.
        _ => Some(TaskError {
            key: Some("unknown".into()),
            ..Default::default()
        }),
    }
}

fn parse_status(s: &str) -> Option<TaskStatus> {
    Some(match s {
        "local" => TaskStatus::Local,
        "remote" => TaskStatus::Remote,
        "complete" => TaskStatus::Complete,
        "cancelled" => TaskStatus::Cancelled,
        _ => return None,
    })
}

/// One `TaskUpdateEvent` per Task model in a persist / unpersist delta (in delta order).
/// Only whitelisted fields are copied, so task payloads (draft bodies, tokens) never cross.
pub fn task_updates(d: &Delta, account_id: &str, scrub: &Scrubber) -> Vec<TaskUpdateEvent> {
    if d.class != "Task" || !matches!(d.kind, DeltaKind::Persist | DeltaKind::Unpersist) {
        return Vec::new();
    }
    let deleted = d.kind == DeltaKind::Unpersist;
    d.models
        .iter()
        .filter_map(|m| {
            let id = m.get("id")?.as_str()?.to_string();
            let status = match m.get("status").and_then(Value::as_str) {
                Some(s) => match parse_status(s) {
                    Some(st) => st,
                    None => {
                        log::warn!("engine {account_id}: task {id} has unknown status {s:?}");
                        return None;
                    }
                },
                None if deleted => TaskStatus::Cancelled,
                None => {
                    log::warn!("engine {account_id}: task {id} persisted without status");
                    return None;
                }
            };
            Some(TaskUpdateEvent {
                id,
                aid: account_id.to_string(),
                account_id: account_id.to_string(),
                cls: m
                    .get("__cls")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                status,
                error: m.get("error").and_then(|e| task_error(e, scrub)),
                undo_placements: m.get("undoPlacements").filter(|u| u.is_object()).cloned(),
                deleted,
            })
        })
        .collect()
}

/// Tasks of one account currently in `remote` (id → class).
#[derive(Debug, Default)]
pub struct RemoteTasks(HashMap<String, String>);

impl RemoteTasks {
    pub fn apply(&mut self, u: &TaskUpdateEvent) {
        if u.status == TaskStatus::Remote && !u.deleted {
            self.0.insert(u.id.clone(), u.cls.clone());
        } else {
            self.0.remove(&u.id);
        }
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    pub fn has_send(&self) -> bool {
        self.0.values().any(|c| c == "SendDraftTask")
    }

    /// Ids of remote SendDraftTasks (for "possibly interrupted" reporting).
    pub fn sends(&self) -> Vec<String> {
        let mut v: Vec<String> = self
            .0
            .iter()
            .filter(|(_, c)| *c == "SendDraftTask")
            .map(|(id, _)| id.clone())
            .collect();
        v.sort();
        v
    }

    pub fn len(&self) -> usize {
        self.0.len()
    }

    pub fn clear(&mut self) {
        self.0.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::delta::{EngineLine, parse_line, tests::fixture_stdout};
    use crate::engine::protocol::OutPacket;
    use serde_json::json;

    fn folder() -> Value {
        json!({"__cls":"Folder","id":"f2","aid":"acct","path":"Archive","role":"archive"})
    }
    fn label(id: &str, role: &str) -> Value {
        json!({"__cls":"Label","id":id,"aid":"acct","path":"INBOX","role":role})
    }
    fn env(cls: &str) -> Value {
        json!({"__cls":cls,"id":"t-1","aid":"acct","status":"local","v":0,"metadata":[],
               "source":"peregrine","canBeUndone":true})
    }
    fn with(mut base: Value, extra: Value) -> Value {
        for (k, v) in extra.as_object().unwrap() {
            base[k] = v.clone();
        }
        base
    }
    fn line(t: &Task) -> Value {
        let l = OutPacket::QueueTask { task: t.clone() }
            .to_line("acct")
            .unwrap();
        serde_json::from_str::<Value>(&l).unwrap()["task"].clone()
    }

    #[test]
    fn accepts_overlay_shapes_and_round_trips() {
        let cases = [
            with(
                env("ChangeStarredTask"),
                json!({"messageIds":["m1"],"starred":true}),
            ),
            with(
                env("ChangeUnreadTask"),
                json!({"threadIds":["t:1","t:2"],"unread":false}),
            ),
            with(
                env("ChangeFolderTask"),
                json!({"threadIds":["t:1"],"folder":folder(),"sourceFolderIds":["f1"]}),
            ),
            with(
                env("ChangeFolderTask"),
                json!({"messageIds":["m1"],"folder":{"__cls":"Folder","id":"f2","aid":"acct","path":"X"},
                       "sourceFolderIds":["f9"],"isUndo":true,
                       "restorePlacements":{"m1":[{"folderId":"f1","bits":3}]}}),
            ),
            with(
                env("ChangeLabelsTask"),
                json!({"threadIds":["t:1"],"labelsToAdd":[],"labelsToRemove":[label("l1","inbox")]}),
            ),
        ];
        for c in cases {
            let t = task_from_json(&c).unwrap_or_else(|e| panic!("{e}: {c}"));
            let out = line(&t);
            // Everything the UI sent is written back exactly (Folder role defaults to "").
            for (k, v) in c.as_object().unwrap() {
                if k == "folder" && v.get("role").is_none() {
                    assert_eq!(out[k]["role"], "");
                    continue;
                }
                assert_eq!(&out[k], v, "{k} in {out}");
            }
            assert!(!(out.get("threadIds").is_some() && out.get("messageIds").is_some()));
        }
        // Minimal envelope (no v/metadata/source) is filled in.
        let t = task_from_json(&json!({"__cls":"ChangeStarredTask","id":"x","aid":"acct",
            "status":"local","threadIds":["t"],"starred":false}))
        .unwrap();
        let out = line(&t);
        assert_eq!(out["v"], 0);
        assert_eq!(out["metadata"], json!([]));
        assert_eq!(out["source"], "peregrine");
        assert_eq!(out["id"], "x");
        assert!(out.get("canBeUndone").is_none());
    }

    #[test]
    fn rejects_bad_tasks() {
        let star = || {
            with(
                env("ChangeStarredTask"),
                json!({"messageIds":["m1"],"starred":true}),
            )
        };
        let bad: Vec<(Value, &str)> = vec![
            (json!([1]), "object"),
            (
                // Allowed since M2, but strictly shaped.
                with(env("SendDraftTask"), json!({"draft":{}})),
                "headerMessageId is missing",
            ),
            (
                with(env("SendDraftTask"), json!({"headerMessageId":"h","draft":{"aid":"acct","hMsgId":"h",
                    "subject":"","body":"","plaintext":false,"from":[{"email":"a@b"}],"to":[{"email":"c@d"}],
                    "folders":{}}})),
                "unexpected key `folders`",
            ),
            (
                with(env("DestroyDraftTask"), json!({"threadIds":["t"]})),
                "unexpected key `threadIds`",
            ),
            (
                with(env("SendFeatureUsageEventTask"), json!({})),
                "not allowed",
            ),
            (with(star(), json!({"__cls": 5})), "__cls"),
            (with(star(), json!({"id": 7})), "task.id"),
            (with(star(), json!({"id": ""})), "task.id"),
            (with(star(), json!({"aid": null})), "task.aid"),
            (with(star(), json!({"status": "remote"})), "status"),
            (
                {
                    let mut v = star();
                    v.as_object_mut().unwrap().remove("status");
                    v
                },
                "status",
            ),
            (with(star(), json!({"v": 3})), "task.v"),
            (with(star(), json!({"metadata": [{"a":1}]})), "metadata"),
            (with(star(), json!({"source": "mailspring"})), "source"),
            (with(star(), json!({"starred": "yes"})), "starred"),
            (with(star(), json!({"canBeUndone": 1})), "canBeUndone"),
            (with(star(), json!({"threadIds": []})), "not both"),
            (with(star(), json!({"threadIds": ["t"]})), "not both"),
            (with(star(), json!({"messageIds": []})), "non-empty"),
            (with(star(), json!({"messageIds": ["m", 3]})), "messageIds"),
            (with(star(), json!({"messageIds": "m"})), "messageIds"),
            (
                with(star(), json!({"taskDescription": "x"})),
                "unexpected key",
            ),
            (
                with(env("ChangeStarredTask"), json!({"starred": true})),
                "threadIds or messageIds",
            ),
            (
                with(env("ChangeUnreadTask"), json!({"threadIds": ["t"]})),
                "unread",
            ),
            (
                with(
                    env("ChangeFolderTask"),
                    json!({"threadIds":["t"],"folder":folder(),"sourceFolderIds":["f2"]}),
                ),
                "destination",
            ),
            (
                with(
                    env("ChangeFolderTask"),
                    json!({"threadIds":["t"],"folder":label("l","")}),
                ),
                "folder.__cls",
            ),
            (
                with(
                    env("ChangeFolderTask"),
                    json!({"threadIds":["t"],
                    "folder":{"__cls":"Folder","id":"f","aid":"other","path":"x"}}),
                ),
                "same account",
            ),
            (
                with(
                    env("ChangeFolderTask"),
                    json!({"threadIds":["t"],
                    "folder":{"__cls":"Folder","id":"f","aid":"acct","path":"x","role":null}}),
                ),
                "role",
            ),
            (
                with(
                    env("ChangeFolderTask"),
                    json!({"threadIds":["t"],"folder":folder(),
                    "restorePlacements":{"m":[{"folderId":"f1","bits":"1"}]}}),
                ),
                "bits",
            ),
            (
                with(
                    env("ChangeLabelsTask"),
                    json!({"messageIds":["m"],"labelsToAdd":[],"labelsToRemove":[label("l","inbox")]}),
                ),
                "thread-scoped",
            ),
            (
                with(
                    env("ChangeLabelsTask"),
                    json!({"threadIds":["t"],"messageIds":["m"],"labelsToAdd":[],"labelsToRemove":[label("l","inbox")]}),
                ),
                "thread-scoped",
            ),
            (
                with(
                    env("ChangeLabelsTask"),
                    json!({"threadIds":["t"],"labelsToAdd":[],
                    "labelsToRemove":[{"__cls":"Label","id":"l","aid":"acct","path":"X","role":null}]}),
                ),
                "role",
            ),
            (
                with(
                    env("ChangeLabelsTask"),
                    json!({"threadIds":["t"],"labelsToRemove":[label("l","")]}),
                ),
                "labelsToAdd is missing",
            ),
            (
                with(
                    env("ChangeLabelsTask"),
                    json!({"threadIds":["t"],"labelsToAdd":[],"labelsToRemove":[]}),
                ),
                "labels to add or remove",
            ),
        ];
        for (v, want) in bad {
            let err = task_from_json(&v)
                .err()
                .unwrap_or_else(|| panic!("accepted: {v}"));
            assert!(err.contains(want), "{v}\n  error {err:?} lacks {want:?}");
        }
    }

    fn fixture_updates(name: &str) -> Vec<TaskUpdateEvent> {
        let scrub = Scrubber::default();
        fixture_stdout(name)
            .iter()
            .filter_map(|l| match parse_line(l) {
                EngineLine::Delta(d) => Some(task_updates(&d, "c0ffee-harness", &scrub)),
                _ => None,
            })
            .flatten()
            .collect()
    }

    #[test]
    fn fixture_task_deltas_map_to_updates() {
        let ups = fixture_updates("dovecot-basic-session.jsonl");
        let seq: Vec<(String, TaskStatus)> =
            ups.iter().map(|u| (u.cls.clone(), u.status)).collect();
        use TaskStatus::*;
        let want = [
            ("ChangeStarredTask", Remote),
            ("ChangeStarredTask", Complete),
            ("ChangeUnreadTask", Local),
            ("ChangeUnreadTask", Remote),
            ("ChangeUnreadTask", Complete),
            ("ChangeFolderTask", Remote),
            ("ChangeFolderTask", Complete),
        ];
        assert_eq!(
            seq,
            want.iter()
                .map(|(c, s)| (c.to_string(), *s))
                .collect::<Vec<_>>()
        );
        for u in &ups {
            assert_eq!(u.aid, "c0ffee-harness");
            assert_eq!(u.account_id, "c0ffee-harness");
            assert!(u.error.is_none());
            assert!(!u.deleted);
            assert_eq!(u.undo_placements.is_some(), u.cls == "ChangeFolderTask");
        }
        let fold = ups.iter().find(|u| u.cls == "ChangeFolderTask").unwrap();
        let up = fold.undo_placements.as_ref().unwrap().as_object().unwrap();
        assert!(!up.is_empty());
        for list in up.values() {
            for p in list.as_array().unwrap() {
                assert!(p["folderId"].is_string() && p["bits"].is_u64(), "{p}");
            }
        }
        // Wire shape matches the overlay's TaskUpdate.
        let w = serde_json::to_value(fold).unwrap();
        assert_eq!(w["__cls"], "ChangeFolderTask");
        assert_eq!(w["status"], "remote");
        assert!(w["error"].is_null());
        assert!(w.get("deleted").is_none());
        assert!(w["undoPlacements"].is_object());
        // The body-sync fixture has no tasks.
        assert!(fixture_updates("dovecot-body-sync-all.jsonl").is_empty());

        // RemoteTasks follows the fixture: nothing left remote at the end.
        let mut rt = RemoteTasks::default();
        let mut max = 0;
        for u in &ups {
            rt.apply(u);
            max = max.max(rt.len());
        }
        assert_eq!(max, 1);
        assert!(rt.is_empty());
    }

    #[test]
    fn errors_unpersist_and_secrets() {
        let scrub = Scrubber::new(["SECRET-TOKEN-123".to_string()]);
        let l = r#"{"type":"persist","modelClass":"Task","modelJSONs":[
            {"__cls":"ChangeFolderTask","id":"a","aid":"x","status":"complete","v":3,
             "error":{"what":"move failed for SECRET-TOKEN-123","key":"no-matching-folder","debuginfo":"d","retryable":false,"offline":false}},
            {"__cls":"SendDraftTask","id":"b","aid":"x","status":"remote","draft":{"body":"<p>private</p>"}},
            {"__cls":"ChangeStarredTask","id":"c","aid":"x","status":"weird"},
            {"__cls":"ChangeStarredTask","id":"d","aid":"x","status":"complete","error":null}]}"#
            .replace('\n', "");
        let EngineLine::Delta(d) = parse_line(&l) else {
            panic!()
        };
        let ups = task_updates(&d, "acct", &scrub);
        assert_eq!(ups.len(), 3, "unknown status skipped");
        let e = ups[0].error.as_ref().unwrap();
        assert_eq!(e.key.as_deref(), Some("no-matching-folder"));
        assert_eq!(e.retryable, Some(false));
        let all = serde_json::to_string(&ups).unwrap();
        assert!(!all.contains("SECRET-TOKEN-123"), "{all}");
        assert!(
            !all.contains("private"),
            "task payloads are not forwarded: {all}"
        );
        assert_eq!(ups[0].aid, "acct");
        assert!(ups[2].error.is_none());

        let mut rt = RemoteTasks::default();
        for u in &ups {
            rt.apply(u);
        }
        assert!(rt.has_send());
        assert_eq!(rt.sends(), vec!["b"]);

        let u = parse_line(r#"{"type":"unpersist","modelClass":"Task","modelJSONs":[{"id":"b"}]}"#);
        let EngineLine::Delta(d) = u else { panic!() };
        let ups = task_updates(&d, "acct", &scrub);
        assert_eq!(ups.len(), 1);
        assert!(ups[0].deleted);
        assert_eq!(ups[0].status, TaskStatus::Cancelled);
        rt.apply(&ups[0]);
        assert!(rt.is_empty());

        // Non-Task deltas produce nothing.
        let m = parse_line(
            r#"{"type":"persist","modelClass":"Message","modelJSONs":[{"id":"m","status":"remote"}]}"#,
        );
        let EngineLine::Delta(d) = m else { panic!() };
        assert!(task_updates(&d, "acct", &scrub).is_empty());
    }
}
