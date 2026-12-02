//! Key/value settings with JSON values.

use rusqlite::{params, OptionalExtension};
use serde::{de::DeserializeOwned, Serialize};

use super::{to_json, AppDb, Result, SettingHook};

impl AppDb {
    /// Install the change hook (one; replaces any previous). It runs after the write commits.
    pub fn set_setting_hook(&self, hook: Option<SettingHook>) {
        *self.setting_hook.write() = hook;
    }

    fn setting_changed(&self, key: &str) {
        self.bump_config_gen();
        let hook = self.setting_hook.read().clone();
        if let Some(h) = hook {
            h(key);
        }
    }

    pub fn setting_get<T: DeserializeOwned>(&self, key: &str) -> Result<Option<T>> {
        let raw: Option<String> = self.read(|c| {
            Ok(c.query_row("SELECT value_json FROM settings WHERE key=?1", [key], |r| r.get(0))
                .optional()?)
        })?;
        raw.map(|s| serde_json::from_str(&s).map_err(Into::into)).transpose()
    }

    pub fn setting_set<T: Serialize + ?Sized>(&self, key: &str, value: &T) -> Result<()> {
        let v = to_json(value)?;
        self.write(|tx| {
            tx.execute(
                "INSERT INTO settings (key, value_json) VALUES (?1,?2) \
                 ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json",
                params![key, v],
            )?;
            Ok(())
        })?;
        self.setting_changed(key);
        Ok(())
    }

    pub fn setting_delete(&self, key: &str) -> Result<bool> {
        let removed = self.write(|tx| Ok(tx.execute("DELETE FROM settings WHERE key=?1", [key])? > 0))?;
        if removed {
            self.setting_changed(key);
        }
        Ok(removed)
    }

    pub fn setting_all(&self) -> Result<Vec<(String, serde_json::Value)>> {
        let rows: Vec<(String, String)> = self.read(|c| {
            let mut s = c.prepare_cached("SELECT key, value_json FROM settings ORDER BY key")?;
            Ok(s.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
                .collect::<rusqlite::Result<_>>()?)
        })?;
        rows.into_iter()
            .map(|(k, v)| Ok((k, serde_json::from_str(&v)?)))
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use crate::appdb::testutil;
    use serde_json::json;

    #[test]
    fn roundtrip() {
        let t = testutil::open();
        assert_eq!(t.db.setting_get::<u32>("undoSendSeconds").unwrap(), None);
        t.db.setting_set("undoSendSeconds", &10u32).unwrap();
        t.db.setting_set("undoSendSeconds", &20u32).unwrap();
        t.db.setting_set("theme", "dark").unwrap();
        assert_eq!(t.db.setting_get::<u32>("undoSendSeconds").unwrap(), Some(20));
        assert_eq!(
            t.db.setting_all().unwrap(),
            vec![("theme".into(), json!("dark")), ("undoSendSeconds".into(), json!(20))]
        );
        assert!(t.db.setting_delete("theme").unwrap());
        assert!(!t.db.setting_delete("theme").unwrap());
    }
}
