//! Outgoing stdin packets, built from typed structs only (docs/engine-protocol.md §3.1):
//! a known `type` with a missing or wrong-typed envelope field aborts the engine, and
//! unknown / unparseable lines vanish silently. `to_line` validates what the types can't
//! (non-empty ids, matching `aid`) so a bad packet is refused here, loudly.
//! Tasks from the UI arrive as JSON and are parsed into these types by `tasks::task_from_json`
//! (strict allowlist); nothing untyped is ever written.
#![allow(dead_code, clippy::large_enum_variant, clippy::enum_variant_names)]

use anyhow::{Result, bail};
use serde::Serialize;
use serde_json::Value;
use std::collections::BTreeMap;

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub enum OutPacket {
    QueueTask {
        task: Task,
    },
    CancelTask {
        #[serde(rename = "taskId")]
        task_id: String,
    },
    WakeWorkers,
    NeedBodies {
        ids: Vec<String>,
    },
}

/// Exactly one of `threadIds` / `messageIds` is serialised: the engine takes the thread path
/// whenever the `threadIds` key exists, even empty (§3.5).
#[derive(Debug, Clone, Serialize, PartialEq)]
pub enum TaskTarget {
    #[serde(rename = "threadIds")]
    Threads(Vec<String>),
    #[serde(rename = "messageIds")]
    Messages(Vec<String>),
}

impl TaskTarget {
    fn ids(&self) -> &[String] {
        match self {
            TaskTarget::Threads(v) | TaskTarget::Messages(v) => v,
        }
    }
}

/// Folder / Label reference inside a task (`path` and `role` are strings; `""` for no role).
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct CategoryRef {
    #[serde(rename = "__cls")]
    pub cls: &'static str, // "Folder" | "Label"
    pub id: String,
    pub aid: String,
    pub path: String,
    pub role: String,
}

/// One copy of a message in `undoPlacements` / `restorePlacements`.
/// `bits`: 1 = unread, 2 = starred, 4 = draft.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Placement {
    #[serde(rename = "folderId")]
    pub folder_id: String,
    pub bits: u32,
}

/// `{name, email}` as in engine `Message.from/to/cc/bcc/replyTo`.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct Contact {
    pub name: String,
    pub email: String,
}

/// File JSON inside `draft.files` (engine-protocol §1.3, §3.5). The engine reads the bytes from
/// `files/<id[0:2]>/<id[2:4]>/<id>/<localFilename or sanitised filename>`.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct DraftFile {
    #[serde(rename = "__cls")]
    pub cls: &'static str, // "File"
    pub id: String,
    pub aid: String,
    pub filename: String,
    pub size: u64,
    #[serde(rename = "contentType")]
    pub content_type: String,
    /// Always null for a draft's own copy.
    #[serde(rename = "messageId")]
    pub message_id: Option<String>,
    /// Set for inline images (`cid:` in the body); the engine adds them as related parts.
    #[serde(rename = "contentId")]
    pub content_id: Option<String>,
    /// The name the client wrote the file under (engine `File::filenameOnDisk`).
    #[serde(rename = "localFilename", skip_serializing_if = "Option::is_none")]
    pub local_filename: Option<String>,
    /// Present only on a forwarded original carried as-is (not copied).
    #[serde(rename = "partId", skip_serializing_if = "Option::is_none")]
    pub part_id: Option<String>,
}

/// The draft `Message` JSON of SyncbackDraftTask / SendDraftTask (engine-protocol §3.5).
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct DraftMessage {
    #[serde(rename = "__cls")]
    pub cls: &'static str, // "Message"
    pub aid: String,
    /// `base58(sha256(aid + ":" + hMsgId))`. Sending it on the first save is equivalent to
    /// omitting it (the engine derives the same id), and later saves must send it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(rename = "hMsgId")]
    pub h_msg_id: String,
    pub subject: String,
    pub body: String,
    pub plaintext: bool,
    pub draft: bool,
    pub from: Vec<Contact>,
    pub to: Vec<Contact>,
    pub cc: Vec<Contact>,
    pub bcc: Vec<Contact>,
    #[serde(rename = "replyTo")]
    pub reply_to: Vec<Contact>,
    pub files: Vec<DraftFile>,
    #[serde(rename = "rthMsgId")]
    pub rth_msg_id: Option<String>,
    #[serde(rename = "fwdMsgId")]
    pub fwd_msg_id: Option<String>,
    /// The thread this draft belongs to on its own account, or "".
    #[serde(rename = "threadId")]
    pub thread_id: String,
    pub metadata: Vec<Value>,
    #[serde(rename = "hImportance", skip_serializing_if = "Option::is_none")]
    pub h_importance: Option<String>,
}

impl DraftMessage {
    fn validate(&self, aid: &str, for_send: bool) -> Result<()> {
        if self.cls != "Message" {
            bail!("draft.__cls must be Message");
        }
        if self.aid != aid {
            bail!("draft.aid does not match the task's aid");
        }
        if self.h_msg_id.trim().is_empty() || self.h_msg_id.contains(char::is_whitespace) {
            bail!("draft.hMsgId must be a non-empty token");
        }
        if self.id.as_deref().is_some_and(str::is_empty) {
            bail!("draft.id is empty");
        }
        if !self.draft {
            bail!("draft.draft must be true");
        }
        if !self.metadata.is_empty() {
            bail!("draft.metadata must be []");
        }
        let contacts = self
            .from
            .iter()
            .chain(&self.to)
            .chain(&self.cc)
            .chain(&self.bcc)
            .chain(&self.reply_to);
        for c in contacts {
            if c.email.trim().is_empty() || !c.email.contains('@') {
                bail!("draft has a recipient or sender without an address");
            }
        }
        if self.from.len() > 1 {
            bail!("draft.from must have at most one entry");
        }
        for f in &self.files {
            if f.cls != "File" || f.id.is_empty() || f.aid != aid {
                bail!("draft file must be a File of the same account with an id");
            }
            if f.filename.is_empty() {
                bail!("draft file has no filename");
            }
            if let Some(n) = &f.local_filename
                && (n.is_empty() || n == "." || n == ".." || n.contains(['/', '\\', '\0']))
            {
                bail!("draft file localFilename is not a plain file name");
            }
        }
        if let Some(i) = &self.h_importance
            && !matches!(i.as_str(), "high" | "low" | "normal")
        {
            bail!("draft.hImportance must be high, low or normal");
        }
        if for_send {
            if self.from.is_empty() {
                bail!("SendDraftTask draft.from[0] is required");
            }
            if self.to.is_empty() && self.cc.is_empty() && self.bcc.is_empty() {
                bail!("SendDraftTask draft has no recipients");
            }
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(tag = "__cls")]
pub enum TaskKind {
    ChangeUnreadTask {
        #[serde(flatten)]
        target: TaskTarget,
        unread: bool,
    },
    ChangeStarredTask {
        #[serde(flatten)]
        target: TaskTarget,
        starred: bool,
    },
    ChangeFolderTask {
        #[serde(flatten)]
        target: TaskTarget,
        folder: CategoryRef,
        #[serde(rename = "sourceFolderIds")]
        source_folder_ids: Vec<String>,
        /// Undo of an earlier ChangeFolderTask: its `undoPlacements` (§3.5).
        #[serde(rename = "restorePlacements", skip_serializing_if = "Option::is_none")]
        restore_placements: Option<BTreeMap<String, Vec<Placement>>>,
    },
    /// Gmail only; thread-scoped (Mailspring refuses messageIds for it).
    ChangeLabelsTask {
        #[serde(rename = "threadIds")]
        thread_ids: Vec<String>,
        #[serde(rename = "labelsToAdd")]
        labels_to_add: Vec<CategoryRef>,
        #[serde(rename = "labelsToRemove")]
        labels_to_remove: Vec<CategoryRef>,
    },
    /// Save a draft locally and upload it to Drafts (patch 0004).
    SyncbackDraftTask {
        #[serde(rename = "headerMessageId")]
        header_message_id: String,
        draft: DraftMessage,
    },
    /// Send a draft. The remote phase runs at most once (§3.5); never re-queue the same task.
    SendDraftTask {
        #[serde(rename = "headerMessageId")]
        header_message_id: String,
        draft: DraftMessage,
        /// Always null (per-recipient bodies are unused by Peregrine).
        #[serde(rename = "perRecipientBodies")]
        per_recipient_bodies: Option<Value>,
        silent: bool,
    },
    /// Delete drafts locally and on the server. Message-scoped by definition.
    DestroyDraftTask {
        #[serde(rename = "messageIds")]
        message_ids: Vec<String>,
    },
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Task {
    pub id: String,
    pub aid: String,
    /// Always "local" for a new task (required string, §3.1).
    pub status: &'static str,
    pub v: u32,
    pub metadata: Vec<Value>,
    pub source: &'static str,
    /// Client-only keys, stored and echoed back by the engine (§3.3).
    #[serde(rename = "canBeUndone", skip_serializing_if = "Option::is_none")]
    pub can_be_undone: Option<bool>,
    #[serde(rename = "isUndo", skip_serializing_if = "Option::is_none")]
    pub is_undo: Option<bool>,
    #[serde(flatten)]
    pub kind: TaskKind,
}

impl Task {
    pub fn new(account_id: &str, kind: TaskKind) -> Self {
        Self {
            id: uuid::Uuid::new_v4().to_string(),
            aid: account_id.to_string(),
            status: "local",
            v: 0,
            metadata: Vec::new(),
            source: "peregrine",
            can_be_undone: None,
            is_undo: None,
            kind,
        }
    }

    pub(crate) fn validate(&self, account_id: &str) -> Result<()> {
        if self.id.is_empty() {
            bail!("task id is empty");
        }
        if self.aid != account_id {
            bail!("task aid {} does not match account {account_id}", self.aid);
        }
        let nonempty = |ids: &[String], what: &str| -> Result<()> {
            if ids.is_empty() || ids.iter().any(|s| s.is_empty()) {
                bail!("{what} must be a non-empty list of non-empty ids");
            }
            Ok(())
        };
        match &self.kind {
            TaskKind::ChangeUnreadTask { target, .. }
            | TaskKind::ChangeStarredTask { target, .. } => nonempty(target.ids(), "task target")?,
            TaskKind::ChangeFolderTask {
                target,
                folder,
                source_folder_ids,
                restore_placements,
            } => {
                nonempty(target.ids(), "task target")?;
                if folder.id.is_empty() {
                    bail!("ChangeFolderTask folder id is empty");
                }
                if folder.cls != "Folder" || folder.aid != self.aid {
                    bail!("ChangeFolderTask folder must be a Folder of the same account");
                }
                if source_folder_ids.iter().any(|s| s.is_empty()) {
                    bail!("sourceFolderIds contains an empty id");
                }
                if restore_placements.as_ref().is_some_and(|m| {
                    m.iter()
                        .any(|(k, v)| k.is_empty() || v.iter().any(|p| p.folder_id.is_empty()))
                }) {
                    bail!("restorePlacements has an empty message or folder id");
                }
                if source_folder_ids.contains(&folder.id) {
                    bail!("sourceFolderIds must not include the destination");
                }
            }
            TaskKind::ChangeLabelsTask {
                thread_ids,
                labels_to_add,
                labels_to_remove,
            } => {
                nonempty(thread_ids, "threadIds")?;
                if labels_to_add.is_empty() && labels_to_remove.is_empty() {
                    bail!("ChangeLabelsTask needs labels to add or remove");
                }
                if labels_to_add
                    .iter()
                    .chain(labels_to_remove)
                    .any(|l| l.path.is_empty() || l.id.is_empty())
                {
                    bail!("label id or path is empty");
                }
                if labels_to_add
                    .iter()
                    .chain(labels_to_remove)
                    .any(|l| l.cls != "Label" || l.aid != self.aid)
                {
                    bail!("ChangeLabelsTask labels must be Labels of the same account");
                }
            }
            TaskKind::SyncbackDraftTask {
                header_message_id,
                draft,
            } => {
                if header_message_id != &draft.h_msg_id {
                    bail!("headerMessageId must equal draft.hMsgId");
                }
                draft.validate(&self.aid, false)?;
            }
            TaskKind::SendDraftTask {
                header_message_id,
                draft,
                per_recipient_bodies,
                ..
            } => {
                if header_message_id != &draft.h_msg_id {
                    bail!("headerMessageId must equal draft.hMsgId");
                }
                if per_recipient_bodies.is_some() {
                    bail!("perRecipientBodies must be null");
                }
                draft.validate(&self.aid, true)?;
            }
            TaskKind::DestroyDraftTask { message_ids } => nonempty(message_ids, "messageIds")?,
        }
        Ok(())
    }
}

impl OutPacket {
    /// Serialises to one stdin line (no trailing newline) after validation.
    pub fn to_line(&self, account_id: &str) -> Result<String> {
        match self {
            OutPacket::QueueTask { task } => task.validate(account_id)?,
            OutPacket::CancelTask { task_id } if task_id.is_empty() => {
                bail!("cancel-task id is empty")
            }
            OutPacket::NeedBodies { ids } if ids.is_empty() || ids.iter().any(|s| s.is_empty()) => {
                bail!("need-bodies ids must be non-empty")
            }
            _ => {}
        }
        Ok(serde_json::to_string(self)?)
    }

    pub fn kind(&self) -> &'static str {
        match self {
            OutPacket::QueueTask { .. } => "queue-task",
            OutPacket::CancelTask { .. } => "cancel-task",
            OutPacket::WakeWorkers => "wake-workers",
            OutPacket::NeedBodies { .. } => "need-bodies",
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn parse(p: &OutPacket) -> Value {
        serde_json::from_str(&p.to_line("acct").unwrap()).unwrap()
    }

    #[test]
    fn simple_packets() {
        assert_eq!(
            parse(&OutPacket::WakeWorkers),
            json!({"type": "wake-workers"})
        );
        assert_eq!(
            parse(&OutPacket::NeedBodies {
                ids: vec!["m1".into()]
            }),
            json!({"type": "need-bodies", "ids": ["m1"]})
        );
        assert_eq!(
            parse(&OutPacket::CancelTask {
                task_id: "t1".into()
            }),
            json!({"type": "cancel-task", "taskId": "t1"})
        );
        assert!(
            OutPacket::NeedBodies { ids: vec![] }
                .to_line("acct")
                .is_err()
        );
        assert!(
            OutPacket::CancelTask { task_id: "".into() }
                .to_line("acct")
                .is_err()
        );
    }

    #[test]
    fn message_scoped_task_omits_thread_ids() {
        let t = Task::new(
            "acct",
            TaskKind::ChangeStarredTask {
                target: TaskTarget::Messages(vec!["m1".into()]),
                starred: true,
            },
        );
        let v = parse(&OutPacket::QueueTask { task: t.clone() });
        let task = &v["task"];
        assert_eq!(v["type"], "queue-task");
        assert_eq!(task["__cls"], "ChangeStarredTask");
        assert_eq!(task["messageIds"], json!(["m1"]));
        assert!(task.get("threadIds").is_none(), "{task}");
        assert_eq!(task["aid"], "acct");
        assert_eq!(task["status"], "local");
        assert_eq!(task["v"], 0);
        assert_eq!(task["starred"], true);
        assert!(task["id"].as_str().unwrap().len() >= 32);
        // Envelope fields the engine reads with .get<string>() are strings.
        for k in ["__cls", "id", "aid", "status"] {
            assert!(task[k].is_string(), "{k}");
        }
    }

    #[test]
    fn thread_scoped_task_omits_message_ids() {
        let t = Task::new(
            "acct",
            TaskKind::ChangeUnreadTask {
                target: TaskTarget::Threads(vec!["t:1".into()]),
                unread: false,
            },
        );
        let task = parse(&OutPacket::QueueTask { task: t })["task"].clone();
        assert_eq!(task["threadIds"], json!(["t:1"]));
        assert!(task.get("messageIds").is_none());
    }

    #[test]
    fn folder_and_labels_tasks() {
        let folder = CategoryRef {
            cls: "Folder",
            id: "f2".into(),
            aid: "acct".into(),
            path: "Archive".into(),
            role: "archive".into(),
        };
        let t = Task::new(
            "acct",
            TaskKind::ChangeFolderTask {
                target: TaskTarget::Messages(vec!["m".into()]),
                folder: folder.clone(),
                source_folder_ids: vec!["f1".into()],
                restore_placements: None,
            },
        );
        let task = parse(&OutPacket::QueueTask { task: t })["task"].clone();
        assert_eq!(
            task["folder"],
            json!({"__cls":"Folder","id":"f2","aid":"acct","path":"Archive","role":"archive"})
        );
        assert_eq!(task["sourceFolderIds"], json!(["f1"]));
        assert!(task.get("threadIds").is_none());

        let bad = Task::new(
            "acct",
            TaskKind::ChangeFolderTask {
                target: TaskTarget::Threads(vec!["t".into()]),
                folder,
                source_folder_ids: vec!["f2".into()],
                restore_placements: None,
            },
        );
        assert!(OutPacket::QueueTask { task: bad }.to_line("acct").is_err());

        let inbox = CategoryRef {
            cls: "Label",
            id: "l".into(),
            aid: "acct".into(),
            path: "INBOX".into(),
            role: "inbox".into(),
        };
        let t = Task::new(
            "acct",
            TaskKind::ChangeLabelsTask {
                thread_ids: vec!["t".into()],
                labels_to_add: vec![],
                labels_to_remove: vec![inbox],
            },
        );
        let task = parse(&OutPacket::QueueTask { task: t })["task"].clone();
        assert_eq!(task["labelsToAdd"], json!([]));
        assert_eq!(task["labelsToRemove"][0]["role"], "inbox");
    }

    #[test]
    fn rejects_bad_tasks() {
        let empty = Task::new(
            "acct",
            TaskKind::ChangeUnreadTask {
                target: TaskTarget::Threads(vec![]),
                unread: true,
            },
        );
        assert!(
            OutPacket::QueueTask { task: empty }
                .to_line("acct")
                .is_err()
        );
        let wrong_aid = Task::new(
            "other",
            TaskKind::ChangeUnreadTask {
                target: TaskTarget::Threads(vec!["t".into()]),
                unread: true,
            },
        );
        assert!(
            OutPacket::QueueTask { task: wrong_aid }
                .to_line("acct")
                .is_err()
        );
    }
}
