//! stdout line parser (docs/engine-protocol.md §4). One JSON object per line; non-JSON lines
//! (the "Waiting for ..." prompts, blank lines, migrate progress) are `Text`.

use serde::Deserialize;
use serde_json::Value;

/// One `ProcessSearchResult` model (engine-protocol §4.3): the progress of a `search-remote`.
/// `thread_ids` are local thread ids, newest first. A failed search has `error` and `done`.
#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
pub struct SearchResult {
    pub id: String,
    #[serde(rename = "accountId", default)]
    pub account_id: String,
    #[serde(default)]
    pub done: bool,
    #[serde(default)]
    pub phase: Option<String>,
    #[serde(rename = "threadIds", default)]
    pub thread_ids: Vec<String>,
    /// Whole-search failure (engine error key or exception text).
    #[serde(default)]
    pub error: Option<String>,
    /// Per-folder failures `{folderId, error}`; the search went on without them.
    #[serde(default)]
    pub errors: Vec<Value>,
    #[serde(default)]
    pub candidates: u64,
    #[serde(default)]
    pub fetched: u64,
    #[serde(default)]
    pub skipped: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeltaKind {
    Persist,
    Unpersist,
    MetadataExpiration,
    Other,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Delta {
    pub kind: DeltaKind,
    pub class: String,
    pub models: Vec<Value>,
}

pub enum EngineLine {
    Blank,
    /// Not JSON (prompts, progress text). Scrub before logging.
    Text(String),
    /// A JSON line with no modelClass that is not a worker-state event.
    Ignored,
    /// `{"type":"worker-state","worker":...}` (WORKER_STATE_EVENTS=1, engine-protocol §4.4):
    /// `worker` is background / foreground / main; `state` is running / sleeping (background),
    /// busy / idle / sleeping (foreground), absent for main's handled-command acks.
    WorkerState {
        worker: String,
        state: Option<String>,
        error: bool,
        /// Why a worker sleeps with `error`, when the engine says (patch 0015: "login-rejected").
        reason: Option<String>,
    },
    /// `ProcessAccountSecretsUpdated`: the rotated refresh token, if any. The rest of the
    /// account JSON is dropped here so it can't be logged by accident.
    SecretsUpdated {
        refresh_token: Option<String>,
    },
    ProcessState {
        connection_error: bool,
    },
    /// `ProcessSearchResult` (one per model; malformed models are dropped).
    SearchResults(Vec<SearchResult>),
    /// Other `Process*` pseudo-classes (identity refresh, ...).
    Process(String),
    Delta(Delta),
}

impl std::fmt::Debug for EngineLine {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            EngineLine::Blank => write!(f, "Blank"),
            EngineLine::Text(_) => write!(f, "Text(..)"),
            EngineLine::Ignored => write!(f, "Ignored"),
            EngineLine::WorkerState { worker, state, error, reason } => {
                write!(f, "WorkerState({worker} {state:?} error={error} reason={reason:?})")
            }
            EngineLine::SecretsUpdated { refresh_token } => {
                write!(
                    f,
                    "SecretsUpdated {{ token: {} }}",
                    if refresh_token.is_some() {
                        "<redacted>"
                    } else {
                        "none"
                    }
                )
            }
            EngineLine::ProcessState { connection_error } => {
                write!(f, "ProcessState({connection_error})")
            }
            EngineLine::SearchResults(r) => write!(f, "SearchResults(×{})", r.len()),
            EngineLine::Process(c) => write!(f, "Process({c})"),
            EngineLine::Delta(d) => {
                write!(f, "Delta({:?} {} ×{})", d.kind, d.class, d.models.len())
            }
        }
    }
}

pub fn parse_line(line: &str) -> EngineLine {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return EngineLine::Blank;
    }
    if !trimmed.starts_with('{') {
        return EngineLine::Text(trimmed.to_string());
    }
    let Ok(Value::Object(mut obj)) = serde_json::from_str::<Value>(trimmed) else {
        return EngineLine::Text(trimmed.to_string());
    };
    let Some(class) = obj
        .get("modelClass")
        .and_then(Value::as_str)
        .map(str::to_string)
    else {
        if obj.get("type").and_then(Value::as_str) == Some("worker-state") {
            return EngineLine::WorkerState {
                worker: obj.get("worker").and_then(Value::as_str).unwrap_or("").to_string(),
                state: obj.get("state").and_then(Value::as_str).map(str::to_string),
                error: obj.get("error").and_then(Value::as_bool).unwrap_or(false),
                reason: obj.get("reason").and_then(Value::as_str).map(str::to_string),
            };
        }
        return EngineLine::Ignored;
    };
    let models = match obj.remove("modelJSONs") {
        Some(Value::Array(v)) => v,
        _ => Vec::new(),
    };
    match class.as_str() {
        "ProcessAccountSecretsUpdated" => {
            // Keep the last non-empty token (one account per process).
            let refresh_token = models
                .iter()
                .rev()
                .filter_map(|m| m.get("settings")?.get("refresh_token")?.as_str())
                .find(|s| !s.is_empty())
                .map(str::to_string);
            EngineLine::SecretsUpdated { refresh_token }
        }
        "ProcessState" => {
            let connection_error = models
                .iter()
                .filter_map(|m| m.get("connectionError")?.as_bool())
                .next_back()
                .unwrap_or(false);
            EngineLine::ProcessState { connection_error }
        }
        "ProcessSearchResult" => EngineLine::SearchResults(
            models
                .into_iter()
                .filter_map(|m| serde_json::from_value::<SearchResult>(m).ok())
                .filter(|r| !r.id.is_empty())
                .collect(),
        ),
        c if c.starts_with("Process") => EngineLine::Process(class),
        _ => {
            let kind = match obj.get("type").and_then(Value::as_str) {
                Some("persist") => DeltaKind::Persist,
                Some("unpersist") => DeltaKind::Unpersist,
                Some("metadata-expiration") => DeltaKind::MetadataExpiration,
                _ => DeltaKind::Other,
            };
            EngineLine::Delta(Delta {
                kind,
                class,
                models,
            })
        }
    }
}

impl Delta {
    fn ids(&self) -> impl Iterator<Item = &str> {
        self.models.iter().filter_map(|m| m.get("id")?.as_str())
    }

    /// Thread ids this delta touches: Thread ids, and `threadId` of Messages.
    pub fn thread_ids(&self) -> Vec<String> {
        match self.class.as_str() {
            "Thread" => self.ids().map(str::to_string).collect(),
            "Message" => self
                .models
                .iter()
                .filter_map(|m| m.get("threadId")?.as_str())
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .collect(),
            _ => Vec::new(),
        }
    }

    pub fn message_ids(&self) -> Vec<String> {
        if self.class == "Message" {
            self.ids().map(str::to_string).collect()
        } else {
            Vec::new()
        }
    }

    /// Message ids whose body arrived in this delta (`body` key present on a persist).
    pub fn bodies_arrived(&self) -> Vec<String> {
        if self.class != "Message" || self.kind != DeltaKind::Persist {
            return Vec::new();
        }
        self.models
            .iter()
            .filter(|m| m.get("body").is_some_and(|b| !b.is_null()))
            .filter_map(|m| m.get("id")?.as_str().map(str::to_string))
            .collect()
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// Lines of a recorded session (tests/fixtures/engine/*.jsonl), stdout only.
    pub(crate) fn fixture_stdout(name: &str) -> Vec<String> {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../tests/fixtures/engine")
            .join(name);
        std::fs::read_to_string(&path)
            .unwrap_or_else(|e| panic!("{}: {e}", path.display()))
            .lines()
            .filter_map(|l| serde_json::from_str::<Value>(l).ok())
            .filter(|o| o["dir"] == "stdout")
            .filter_map(|o| o["line"].as_str().map(str::to_string))
            .collect()
    }

    #[test]
    fn parses_recorded_session() {
        let lines = fixture_stdout("dovecot-basic-session.jsonl");
        assert!(!lines.is_empty());
        let mut classes = std::collections::BTreeMap::<String, usize>::new();
        let mut threads = std::collections::BTreeSet::new();
        let mut bodies = std::collections::BTreeSet::new();
        let mut ignored = 0;
        for l in &lines {
            match parse_line(l) {
                EngineLine::Delta(d) => {
                    assert_eq!(d.kind, DeltaKind::Persist);
                    *classes.entry(d.class.clone()).or_default() += 1;
                    threads.extend(d.thread_ids());
                    bodies.extend(d.bodies_arrived());
                    if d.class == "Message" {
                        // Every Message delta's thread is reported.
                        for m in &d.models {
                            assert!(threads.contains(m["threadId"].as_str().unwrap()));
                        }
                    }
                }
                EngineLine::WorkerState { worker, .. } => {
                    assert!(["background", "foreground", "main"].contains(&worker.as_str()), "{worker}");
                    ignored += 1
                }
                EngineLine::Ignored => {}
                // Handshake prompts and progress text.
                EngineLine::Text(t) => assert!(
                    t.starts_with("Waiting for") || t.starts_with("Running"),
                    "{t}"
                ),
                other => panic!("unexpected {other:?}"),
            }
        }
        assert!(ignored > 0, "worker-state lines are parsed");
        for c in ["Folder", "Message", "Thread", "Task", "File"] {
            assert!(classes.contains_key(c), "{c} missing: {classes:?}");
        }
        assert!(threads.iter().all(|t| t.starts_with("t:")));
        assert_eq!(bodies.len(), 14, "initial Message batch carries 14 bodies");
    }

    #[test]
    fn non_json_and_process_lines() {
        assert!(matches!(parse_line(""), EngineLine::Blank));
        assert!(matches!(
            parse_line("Waiting for Account JSON:"),
            EngineLine::Text(_)
        ));
        assert!(matches!(parse_line("{not json"), EngineLine::Text(_)));
        match parse_line(r#"{"type":"worker-state","worker":"background","state":"sleeping","wake":3,"error":true}"#) {
            EngineLine::WorkerState { worker, state, error, reason } => {
                assert_eq!((worker.as_str(), state.as_deref(), error), ("background", Some("sleeping"), true));
                assert_eq!(reason, None);
            }
            other => panic!("{other:?}"),
        }
        match parse_line(r#"{"type":"worker-state","worker":"main","handled":"need-bodies","count":1,"interrupted":true}"#) {
            EngineLine::WorkerState { worker, state, error, .. } => {
                assert_eq!((worker.as_str(), state, error), ("main", None, false))
            }
            other => panic!("{other:?}"),
        }
        match parse_line(r#"{"type":"worker-state","worker":"foreground","state":"sleeping","error":true,"reason":"login-rejected"}"#) {
            EngineLine::WorkerState { worker, state, error, reason } => {
                assert_eq!((worker.as_str(), state.as_deref(), error), ("foreground", Some("sleeping"), true));
                assert_eq!(reason.as_deref(), Some("login-rejected"));
            }
            other => panic!("{other:?}"),
        }
        assert!(matches!(parse_line(r#"{"type":"other"}"#), EngineLine::Ignored));
        assert!(matches!(
            parse_line(
                r#"{"type":"persist","modelClass":"ProcessState","modelJSONs":[{"id":"a","accountId":"a","connectionError":true}]}"#
            ),
            EngineLine::ProcessState {
                connection_error: true
            }
        ));
        let l = r#"{"type":"persist","modelClass":"ProcessAccountSecretsUpdated","modelJSONs":[{"id":"a","settings":{"refresh_token":"NEW-SECRET"}}]}"#;
        match parse_line(l) {
            EngineLine::SecretsUpdated { refresh_token } => {
                assert_eq!(refresh_token.as_deref(), Some("NEW-SECRET"))
            }
            other => panic!("{other:?}"),
        }
        assert!(!format!("{:?}", parse_line(l)).contains("NEW-SECRET"));
        let s = parse_line(
            r#"{"type":"persist","modelClass":"ProcessSearchResult","modelJSONs":[{"id":"s1","accountId":"a","done":false,"phase":"searching","threadIds":["t:1","t:2"],"errors":[],"candidates":0,"fetched":0,"skipped":0},{"bad":1}]}"#,
        );
        let EngineLine::SearchResults(r) = s else { panic!("{s:?}") };
        assert_eq!(r.len(), 1);
        assert_eq!(r[0].thread_ids, vec!["t:1", "t:2"]);
        assert_eq!((r[0].id.as_str(), r[0].account_id.as_str(), r[0].done), ("s1", "a", false));
        let f = parse_line(
            r#"{"type":"persist","modelClass":"ProcessSearchResult","modelJSONs":[{"id":"s1","accountId":"a","done":true,"error":"ErrorAuthentication"}]}"#,
        );
        let EngineLine::SearchResults(r) = f else { panic!() };
        assert!(r[0].done && r[0].thread_ids.is_empty());
        assert_eq!(r[0].error.as_deref(), Some("ErrorAuthentication"));
        let u = parse_line(
            r#"{"type":"unpersist","modelClass":"Message","modelJSONs":[{"id":"m","threadId":"t:m"}]}"#,
        );
        let EngineLine::Delta(d) = u else { panic!() };
        assert_eq!(d.kind, DeltaKind::Unpersist);
        assert_eq!(d.thread_ids(), vec!["t:m"]);
        assert!(d.bodies_arrived().is_empty());
    }
}
