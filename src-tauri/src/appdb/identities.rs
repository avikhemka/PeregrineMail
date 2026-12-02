//! Sending identities (per account; one default each) and From rules (recipient domain → identity).

use rusqlite::{params, Connection, OptionalExtension, Row};
use serde::{Deserialize, Serialize};

use super::{new_id, AppDb, AppDbError, Result};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Identity {
    pub id: String,
    pub account_id: String,
    pub email: String,
    pub name: String,
    pub signature_html: String,
    pub is_default: bool,
}

#[derive(Debug, Clone)]
pub struct NewIdentity {
    pub account_id: String,
    pub email: String,
    pub name: String,
    pub signature_html: String,
    pub is_default: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FromRule {
    pub domain: String,
    pub identity_id: String,
}

const COLS: &str = "id, account_id, email, name, signature_html, is_default";

fn from_row(r: &Row) -> rusqlite::Result<Identity> {
    Ok(Identity {
        id: r.get("id")?,
        account_id: r.get("account_id")?,
        email: r.get("email")?,
        name: r.get("name")?,
        signature_html: r.get("signature_html")?,
        is_default: r.get("is_default")?,
    })
}

fn get_in(c: &Connection, id: &str) -> Result<Identity> {
    c.query_row(&format!("SELECT {COLS} FROM identities WHERE id=?1"), [id], from_row)
        .optional()?
        .ok_or_else(|| AppDbError::NotFound { kind: "identity", id: id.into() })
}

fn normalize_domain(d: &str) -> String {
    d.trim().trim_start_matches('@').trim_end_matches('.').to_ascii_lowercase()
}

impl AppDb {
    /// Run an identity write; bump `config_gen` after it commits (addresses changed).
    fn bump_config_gen_after<T>(&self, f: impl FnOnce() -> Result<T>) -> Result<T> {
        let r = f();
        self.bump_config_gen();
        r
    }

    /// Add an identity. The first identity of an account becomes its default.
    pub fn identity_add(&self, n: NewIdentity) -> Result<Identity> {
        self.bump_config_gen_after(|| self.write(|tx| {
            let has_any: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM identities WHERE account_id=?1)",
                [&n.account_id],
                |r| r.get(0),
            )?;
            let make_default = n.is_default || !has_any;
            if make_default {
                tx.execute("UPDATE identities SET is_default=0 WHERE account_id=?1", [&n.account_id])?;
            }
            let id = new_id();
            tx.execute(
                "INSERT INTO identities (id, account_id, email, name, signature_html, is_default) \
                 VALUES (?1,?2,?3,?4,?5,?6)",
                params![id, n.account_id, n.email.trim(), n.name, n.signature_html, make_default],
            )
            .map_err(|e| match e {
                rusqlite::Error::SqliteFailure(f, _)
                    if f.code == rusqlite::ErrorCode::ConstraintViolation =>
                {
                    AppDbError::Conflict(format!("identity {} already exists", n.email))
                }
                e => e.into(),
            })?;
            get_in(tx, &id)
        }))
    }

    /// Seed an account's first identity: inserts only when the account has none, in one
    /// write transaction, so concurrent first uses (draft_create racing identities_list)
    /// never collide on UNIQUE(account_id, email). Returns whether a row was added.
    pub fn identity_seed(&self, n: NewIdentity) -> Result<bool> {
        self.bump_config_gen_after(|| self.write(|tx| {
            let has_any: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM identities WHERE account_id=?1)",
                [&n.account_id],
                |r| r.get(0),
            )?;
            if has_any {
                return Ok(false);
            }
            let added = tx.execute(
                "INSERT OR IGNORE INTO identities (id, account_id, email, name, signature_html, is_default) \
                 VALUES (?1,?2,?3,?4,?5,1)",
                params![new_id(), n.account_id, n.email.trim(), n.name, n.signature_html],
            )?;
            Ok(added > 0)
        }))
    }

    /// Update name / signature (email and account are fixed).
    pub fn identity_update(&self, id: &str, name: &str, signature_html: &str) -> Result<Identity> {
        self.write(|tx| {
            let n = tx.execute(
                "UPDATE identities SET name=?2, signature_html=?3 WHERE id=?1",
                params![id, name, signature_html],
            )?;
            if n == 0 {
                return Err(AppDbError::NotFound { kind: "identity", id: id.into() });
            }
            get_in(tx, id)
        })
    }

    pub fn identity_set_default(&self, id: &str) -> Result<Identity> {
        self.write(|tx| {
            let cur = get_in(tx, id)?;
            tx.execute("UPDATE identities SET is_default=0 WHERE account_id=?1", [&cur.account_id])?;
            tx.execute("UPDATE identities SET is_default=1 WHERE id=?1", [id])?;
            get_in(tx, id)
        })
    }

    /// Delete an identity (and its From rules). If it was the default, the
    /// account's oldest remaining identity becomes default.
    pub fn identity_delete(&self, id: &str) -> Result<()> {
        self.bump_config_gen_after(|| self.write(|tx| {
            let cur = get_in(tx, id)?;
            tx.execute("DELETE FROM identities WHERE id=?1", [id])?;
            if cur.is_default {
                tx.execute(
                    "UPDATE identities SET is_default=1 WHERE id = \
                     (SELECT id FROM identities WHERE account_id=?1 ORDER BY rowid LIMIT 1)",
                    [&cur.account_id],
                )?;
            }
            Ok(())
        }))
    }

    pub fn identity_get(&self, id: &str) -> Result<Identity> {
        self.read(|c| get_in(c, id))
    }

    /// All identities, or one account's; default first.
    pub fn identity_list(&self, account_id: Option<&str>) -> Result<Vec<Identity>> {
        self.read(|c| {
            let mut s = c.prepare_cached(&format!(
                "SELECT {COLS} FROM identities WHERE (?1 IS NULL OR account_id=?1) \
                 ORDER BY account_id, is_default DESC, rowid"
            ))?;
            Ok(s.query_map([account_id], from_row)?.collect::<rusqlite::Result<Vec<_>>>()?)
        })
    }

    pub fn identity_default(&self, account_id: &str) -> Result<Option<Identity>> {
        self.read(|c| {
            Ok(c.query_row(
                &format!("SELECT {COLS} FROM identities WHERE account_id=?1 AND is_default=1"),
                [account_id],
                from_row,
            )
            .optional()?)
        })
    }

    // ---- From rules ------------------------------------------------------

    pub fn from_rule_set(&self, domain: &str, identity_id: &str) -> Result<FromRule> {
        let domain = normalize_domain(domain);
        self.write(|tx| {
            get_in(tx, identity_id)?;
            tx.execute(
                "INSERT INTO from_rules (domain, identity_id) VALUES (?1,?2) \
                 ON CONFLICT(domain) DO UPDATE SET identity_id=excluded.identity_id",
                params![domain, identity_id],
            )?;
            Ok(FromRule { domain: domain.clone(), identity_id: identity_id.into() })
        })
    }

    pub fn from_rule_remove(&self, domain: &str) -> Result<bool> {
        let domain = normalize_domain(domain);
        self.write(|tx| Ok(tx.execute("DELETE FROM from_rules WHERE domain=?1", [domain])? > 0))
    }

    pub fn from_rule_list(&self) -> Result<Vec<FromRule>> {
        self.read(|c| {
            let mut s = c.prepare_cached("SELECT domain, identity_id FROM from_rules ORDER BY domain")?;
            Ok(s.query_map([], |r| Ok(FromRule { domain: r.get(0)?, identity_id: r.get(1)? }))?
                .collect::<rusqlite::Result<Vec<_>>>()?)
        })
    }

    /// Identity for a recipient address: exact domain, then each parent domain
    /// (`a.b.example.com` → `b.example.com` → `example.com`).
    pub fn from_rule_resolve(&self, recipient_email: &str) -> Result<Option<Identity>> {
        let Some((_, domain)) = recipient_email.rsplit_once('@') else {
            return Ok(None);
        };
        let mut d = normalize_domain(domain);
        self.read(|c| loop {
            let hit: Option<String> = c
                .query_row("SELECT identity_id FROM from_rules WHERE domain=?1", [&d], |r| r.get(0))
                .optional()?;
            if let Some(id) = hit {
                return Ok(Some(get_in(c, &id)?));
            }
            match d.split_once('.') {
                Some((_, rest)) if rest.contains('.') => d = rest.to_string(),
                _ => return Ok(None),
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::appdb::testutil;

    fn ni(acc: &str, email: &str, def: bool) -> NewIdentity {
        NewIdentity {
            account_id: acc.into(),
            email: email.into(),
            name: "Me".into(),
            signature_html: "<p>sig</p>".into(),
            is_default: def,
        }
    }

    #[test]
    fn seed_is_idempotent_under_concurrency() {
        let t = testutil::open();
        let db = &t.db;
        let added: Vec<bool> = std::thread::scope(|s| {
            let hs: Vec<_> = (0..8).map(|_| s.spawn(|| db.identity_seed(ni("a", "me@x.com", true)))).collect();
            hs.into_iter().map(|h| h.join().unwrap().unwrap()).collect()
        });
        assert_eq!(added.iter().filter(|a| **a).count(), 1, "exactly one seed wins");
        let l = db.identity_list(Some("a")).unwrap();
        assert_eq!(l.len(), 1);
        assert!(l[0].is_default);
        // An account that already has identities is left alone.
        assert!(!db.identity_seed(ni("a", "other@x.com", true)).unwrap());
    }

    #[test]
    fn defaults_and_rules() {
        let t = testutil::open();
        let a = t.db.identity_add(ni("acc", "me@x.com", false)).unwrap();
        assert!(a.is_default, "first identity becomes default");
        let b = t.db.identity_add(ni("acc", "alias@x.com", false)).unwrap();
        assert!(!b.is_default);
        assert!(matches!(t.db.identity_add(ni("acc", "me@x.com", false)), Err(AppDbError::Conflict(_))));
        t.db.identity_set_default(&b.id).unwrap();
        assert_eq!(t.db.identity_default("acc").unwrap().unwrap().id, b.id);
        assert!(!t.db.identity_get(&a.id).unwrap().is_default);
        assert_eq!(t.db.identity_list(Some("acc")).unwrap()[0].id, b.id);

        t.db.from_rule_set("@Client.COM", &a.id).unwrap();
        assert_eq!(t.db.from_rule_resolve("bob@client.com").unwrap().unwrap().id, a.id);
        assert_eq!(t.db.from_rule_resolve("bob@eu.mail.client.com").unwrap().unwrap().id, a.id);
        assert!(t.db.from_rule_resolve("bob@other.com").unwrap().is_none());
        assert!(t.db.from_rule_resolve("not-an-address").unwrap().is_none());
        assert!(t.db.from_rule_set("x.com", "missing").is_err());

        let u = t.db.identity_update(&a.id, "New", "<b>s</b>").unwrap();
        assert_eq!((u.name.as_str(), u.signature_html.as_str()), ("New", "<b>s</b>"));

        // deleting the default promotes another; rules cascade
        t.db.identity_delete(&b.id).unwrap();
        assert_eq!(t.db.identity_default("acc").unwrap().unwrap().id, a.id);
        t.db.identity_delete(&a.id).unwrap();
        assert!(t.db.from_rule_list().unwrap().is_empty());
        assert!(t.db.identity_default("acc").unwrap().is_none());
    }
}
