//! Engine launch: configuration, environment and the one-shot modes (`migrate`, `reset`).
//! The long-running `sync` process is driven by the supervisor (`mod.rs`).

use std::collections::HashSet;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result};
use serde_json::Value;
use tokio::io::AsyncWriteExt;
use tokio::process::Command;

use super::scrub::Scrubber;

#[derive(Debug, Clone)]
pub struct EngineConfig {
    /// Absolute path of `mailsync` (spawned by absolute path so ICU finds its tz files).
    pub binary: PathBuf,
    /// `CONFIG_DIR_PATH`.
    pub config_dir: PathBuf,
    /// `ICU_TIMEZONE_FILES_DIR`.
    pub tzdata_dir: PathBuf,
    /// `BODY_SYNC_MAX_AGE_DAYS` (patch 0002): `all` (the app default, ACC-7) or a number of
    /// days, from the `sync.bodyWindowDays` setting. Read by the engine once, at launch.
    pub body_window: String,
}

/// The default offline window (ACC-7): every body, whatever its age.
pub const BODY_WINDOW_ALL: &str = "all";
/// Largest accepted window in days (~200 years; the setting's validation bound).
pub const BODY_WINDOW_MAX_DAYS: i64 = 73_000;

/// `BODY_SYNC_MAX_AGE_DAYS` for a `sync.bodyWindowDays` value: a whole number of days in
/// 1..=73000, else `all` (absent, `"all"` or anything invalid).
pub fn body_window_env(v: Option<&Value>) -> String {
    let days = v.and_then(|v| v.as_i64().or_else(|| v.as_f64().filter(|f| f.fract() == 0.0).map(|f| f as i64)));
    match days {
        Some(n) if (1..=BODY_WINDOW_MAX_DAYS).contains(&n) => n.to_string(),
        _ => BODY_WINDOW_ALL.to_string(),
    }
}

impl EngineConfig {
    pub fn from_paths() -> Self {
        Self {
            binary: crate::paths::engine_binary(),
            config_dir: crate::paths::engine_config_dir(),
            tzdata_dir: crate::paths::engine_tzdata_dir(),
            body_window: BODY_WINDOW_ALL.to_string(),
        }
    }

    /// The environment every engine process gets (`env -i` plus these, §1.2). Provider
    /// variables come from the launch spec.
    pub fn base_env(&self) -> Vec<(String, String)> {
        let mut env = vec![
            (
                "CONFIG_DIR_PATH".to_string(),
                self.config_dir.display().to_string(),
            ),
            ("IDENTITY_SERVER".to_string(), "disabled".to_string()),
            ("BODY_SYNC_MAX_AGE_DAYS".to_string(), self.body_window.clone()),
            (
                "ICU_TIMEZONE_FILES_DIR".to_string(),
                self.tzdata_dir.display().to_string(),
            ),
            // worker-state lines: the sync indicator (`engine:sync-state`) and the moment the
            // foreground keeps need-bodies (engine-protocol §4.4).
            ("WORKER_STATE_EVENTS".to_string(), "1".to_string()),
        ];
        // Patch 0014: calendar and contact sync stay on; tests and benches that want the
        // engine's mail sync alone set PEREGRINE_CALENDAR_CONTACTS_SYNC=0 (no setting).
        if std::env::var("PEREGRINE_CALENDAR_CONTACTS_SYNC").as_deref() == Ok("0") {
            env.push(("CALENDAR_CONTACTS_SYNC".to_string(), "0".to_string()));
        }
        for k in ["HOME", "TMPDIR", "LANG", "USER"] {
            if let Ok(v) = std::env::var(k) {
                env.push((k.to_string(), v));
            }
        }
        env
    }

    pub fn command(&self, mode: &str, extra_env: &[(String, String)]) -> Command {
        let mut cmd = Command::new(&self.binary);
        cmd.arg("--mode")
            .arg(mode)
            .env_clear()
            .envs(self.base_env())
            .envs(extra_env.iter().cloned())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        cmd
    }

    pub fn log_file(&self, account_id: &str) -> PathBuf {
        self.config_dir.join(format!("mailsync-{account_id}.log"))
    }
}

/// Everything needed to spawn one account's engine. Holds secrets: never log it.
pub struct LaunchSpec {
    pub email: String,
    /// Engine account JSON, including `settings.refresh_token`.
    pub account_json: Value,
    /// Provider env vars (`GMAIL_CLIENT_ID/SECRET`, `MS_OAUTH_TOKEN_URL`).
    pub env: Vec<(String, String)>,
    /// Literal secrets to scrub from output.
    pub secrets: Vec<String>,
}

impl std::fmt::Debug for LaunchSpec {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LaunchSpec")
            .field("email", &self.email)
            .finish_non_exhaustive()
    }
}

impl LaunchSpec {
    /// The two handshake lines: account JSON then the `null` identity (§1.1, never argv).
    pub fn handshake(&self) -> String {
        format!("{}\nnull\n", self.account_json)
    }
}

#[derive(Debug)]
pub struct OneShot {
    pub code: Option<i32>,
    pub signal: Option<i32>,
    /// Scrubbed. Kept for diagnostics (Debug output).
    #[allow(dead_code)]
    pub stdout: String,
    /// Scrubbed.
    pub stderr: String,
    /// The last stdout line that parses as a JSON object (§1.4).
    pub last_json: Option<Value>,
}

impl OneShot {
    pub fn ok(&self) -> bool {
        self.code == Some(0)
            && self
                .last_json
                .as_ref()
                .is_some_and(|j| j.get("error").is_some_and(Value::is_null))
    }

    pub fn error_text(&self) -> String {
        if let Some(e) = self
            .last_json
            .as_ref()
            .and_then(|j| j.get("error"))
            .and_then(Value::as_str)
        {
            return e.to_string();
        }
        let tail: String = self
            .stderr
            .lines()
            .rev()
            .take(5)
            .collect::<Vec<_>>()
            .join(" | ");
        format!("exit {:?} signal {:?} {}", self.code, self.signal, tail)
    }
}

pub fn last_json_line(stdout: &str) -> Option<Value> {
    stdout
        .lines()
        .rev()
        .map(str::trim)
        .filter(|l| l.starts_with('{'))
        .find_map(|l| {
            serde_json::from_str::<Value>(l)
                .ok()
                .filter(Value::is_object)
        })
}

/// Pids of running one-shot children, so app quit can kill them (the runtime is not shut
/// down on exit, so `kill_on_drop` alone never fires for them).
#[derive(Debug, Clone, Default)]
pub struct OneShotPids(Arc<parking_lot::Mutex<HashSet<u32>>>);

impl OneShotPids {
    pub fn snapshot(&self) -> HashSet<u32> {
        self.0.lock().clone()
    }
}

/// Removes a pid from `OneShotPids` when `run_oneshot` returns (any path).
struct OneShotGuard<'a>(&'a OneShotPids, u32);

impl Drop for OneShotGuard<'_> {
    fn drop(&mut self) {
        self.0.0.lock().remove(&self.1);
    }
}

/// Runs a one-shot mode to completion (stdin: `input` then EOF). The child's pid is in
/// `pids` while it runs.
pub async fn run_oneshot(
    cfg: &EngineConfig,
    mode: &str,
    env: &[(String, String)],
    input: Option<String>,
    scrub: &Scrubber,
    timeout: Duration,
    pids: &OneShotPids,
) -> Result<OneShot> {
    use std::os::unix::process::ExitStatusExt;
    let mut child = cfg
        .command(mode, env)
        .spawn()
        .with_context(|| format!("spawning {} --mode {mode}", cfg.binary.display()))?;
    let pid = child.id().unwrap_or(0);
    pids.0.lock().insert(pid);
    let _guard = OneShotGuard(pids, pid);
    let mut stdin = child.stdin.take().context("no stdin")?;
    if let Some(input) = input {
        stdin.write_all(input.as_bytes()).await?;
        stdin.flush().await?;
    }
    drop(stdin);
    let out = tokio::time::timeout(timeout, child.wait_with_output())
        .await
        .with_context(|| format!("--mode {mode} did not finish within {timeout:?}"))??;
    let stdout = String::from_utf8_lossy(&out.stdout);
    Ok(OneShot {
        code: out.status.code(),
        signal: out.status.signal(),
        last_json: last_json_line(&stdout),
        stdout: scrub.scrub(&stdout),
        stderr: scrub.scrub(&String::from_utf8_lossy(&out.stderr)),
    })
}

/// Last `max_bytes` of a file as text (engine log tail for exit classification).
pub fn tail_file(path: &std::path::Path, max_bytes: u64) -> String {
    use std::io::{Read, Seek, SeekFrom};
    let Ok(mut f) = std::fs::File::open(path) else {
        return String::new();
    };
    let len = f.metadata().map(|m| m.len()).unwrap_or(0);
    let _ = f.seek(SeekFrom::Start(len.saturating_sub(max_bytes)));
    let mut buf = Vec::new();
    let _ = f.read_to_end(&mut buf);
    String::from_utf8_lossy(&buf).into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn last_json_line_skips_progress() {
        let out = "\nRunning Setup\nRunning Migration\n{\"x\":1}\nlog\n{\"error\":null}";
        assert_eq!(
            last_json_line(out).unwrap(),
            serde_json::json!({"error": null})
        );
        assert!(last_json_line("nothing").is_none());
    }

    /// The engine gets a cleared environment plus `base_env` and the launch spec's provider
    /// variables. `X_MAILER` is never passed (engine patch 0006 then writes
    /// `X-Mailer: Peregrine`), so a value in the app's own environment cannot reach it.
    #[test]
    fn engine_env_is_explicit_and_leaves_x_mailer_unset() {
        let cfg = EngineConfig {
            binary: PathBuf::from("/nonexistent/mailsync"),
            config_dir: PathBuf::from("/tmp/peregrine-test-config"),
            tzdata_dir: PathBuf::from("/tmp/peregrine-test-tz"),
            body_window: BODY_WINDOW_ALL.into(),
        };
        let env = cfg.base_env();
        let get = |k: &str| env.iter().find(|(n, _)| n == k).map(|(_, v)| v.as_str());
        assert_eq!(get("IDENTITY_SERVER"), Some("disabled"));
        assert_eq!(get("BODY_SYNC_MAX_AGE_DAYS"), Some("all"));
        assert_eq!(get("CONFIG_DIR_PATH"), Some("/tmp/peregrine-test-config"));
        assert_eq!(get("X_MAILER"), None);
        assert_eq!(get("WORKER_STATE_EVENTS"), Some("1"));
        // Calendar and contact sync stay on unless the test-only switch is set.
        if std::env::var("PEREGRINE_CALENDAR_CONTACTS_SYNC").is_err() {
            assert_eq!(get("CALENDAR_CONTACTS_SYNC"), None);
        }
        for (k, _) in &env {
            assert!(
                [
                    "CONFIG_DIR_PATH",
                    "IDENTITY_SERVER",
                    "BODY_SYNC_MAX_AGE_DAYS",
                    "ICU_TIMEZONE_FILES_DIR",
                    "WORKER_STATE_EVENTS",
                    "CALENDAR_CONTACTS_SYNC",
                    "HOME",
                    "TMPDIR",
                    "LANG",
                    "USER"
                ]
                .contains(&k.as_str()),
                "unexpected engine env var {k}"
            );
        }
        let extra = vec![("GMAIL_CLIENT_ID".to_string(), "id".to_string())];
        let cmd = cfg.command("sync", &extra);
        let names: Vec<String> = cmd
            .as_std()
            .get_envs()
            .map(|(k, _)| k.to_string_lossy().into_owned())
            .collect();
        assert!(names.iter().any(|k| k == "GMAIL_CLIENT_ID"));
        assert!(!names.iter().any(|k| k == "X_MAILER"));
    }

    /// ACC-7: the setting reaches the engine; unset or invalid keeps every body.
    #[test]
    fn body_window_comes_from_the_setting() {
        use serde_json::json;
        assert_eq!(body_window_env(None), "all");
        assert_eq!(body_window_env(Some(&json!("all"))), "all");
        assert_eq!(body_window_env(Some(&json!(30))), "30");
        assert_eq!(body_window_env(Some(&json!(365.0))), "365");
        for bad in [json!(0), json!(-5), json!(73_001), json!("foo"), json!(1.5), json!(null)] {
            assert_eq!(body_window_env(Some(&bad)), "all", "{bad}");
        }
        let cfg = EngineConfig {
            binary: PathBuf::from("/nonexistent/mailsync"),
            config_dir: PathBuf::from("/tmp/peregrine-test-config"),
            tzdata_dir: PathBuf::from("/tmp/peregrine-test-tz"),
            body_window: body_window_env(Some(&json!(30))),
        };
        let env = cfg.base_env();
        assert!(env.contains(&("BODY_SYNC_MAX_AGE_DAYS".to_string(), "30".to_string())));
        assert_eq!(EngineConfig { body_window: body_window_env(None), ..cfg }.base_env()
            .into_iter().find(|(k, _)| k == "BODY_SYNC_MAX_AGE_DAYS").unwrap().1, "all");
    }
}
