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
    /// Resolved from the signature library: the default for new emails ("" = none).
    pub signature_html: String,
    /// Resolved default for replies and forwards ("" = none).
    #[serde(default)]
    pub reply_signature_html: String,
    /// Library entry for new emails (None = no signature).
    #[serde(default)]
    pub signature_id: Option<String>,
    /// Library entry for replies / forwards when not the same as new emails (None = none).
    #[serde(default)]
    pub reply_signature_id: Option<String>,
    /// Replies and forwards use the new-email signature (the default).
    #[serde(default = "yes")]
    pub reply_same_as_new: bool,
    pub is_default: bool,
    /// A signature choice was made (an entry or "none"). A Gmail import only assigns its
    /// entry to an identity that has never had one.
    #[serde(skip)]
    pub signature_chosen: bool,
}

fn yes() -> bool {
    true
}

/// What an identity uses for new emails.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SigChoice {
    None,
    Entry(String),
}

/// What an identity uses for replies and forwards.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReplySigChoice {
    SameAsNew,
    None,
    Entry(String),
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

/// Identity columns with the library signatures resolved (`FROM {FROM}` gives `i`, `sn`, `sr`).
const COLS: &str = "i.id, i.account_id, i.email, i.name, i.is_default, i.sig_new, i.sig_reply, \
     COALESCE(sn.html, '') AS sig_new_html, COALESCE(sr.html, '') AS sig_reply_html";
const FROM: &str = "identities i LEFT JOIN signatures sn ON sn.id = i.sig_new \
     LEFT JOIN signatures sr ON sr.id = i.sig_reply";

fn from_row(r: &Row) -> rusqlite::Result<Identity> {
    let sig_new: Option<String> = r.get("sig_new")?;
    let sig_reply: Option<String> = r.get("sig_reply")?;
    let new_html: String = r.get("sig_new_html")?;
    let reply_same = sig_reply.is_none();
    Ok(Identity {
        id: r.get("id")?,
        account_id: r.get("account_id")?,
        email: r.get("email")?,
        name: r.get("name")?,
        reply_signature_html: if reply_same { new_html.clone() } else { r.get("sig_reply_html")? },
        signature_html: new_html,
        signature_chosen: sig_new.is_some(),
        signature_id: sig_new.filter(|s| !s.is_empty()),
        reply_signature_id: sig_reply.filter(|s| !s.is_empty()),
        reply_same_as_new: reply_same,
        is_default: r.get("is_default")?,
    })
}

fn get_in(c: &Connection, id: &str) -> Result<Identity> {
    c.query_row(&format!("SELECT {COLS} FROM {FROM} WHERE i.id=?1"), [id], from_row)
        .optional()?
        .ok_or_else(|| AppDbError::NotFound { kind: "identity", id: id.into() })
}

/// The library entry holding exactly `html`, or a new one named `name` (source manual).
pub(super) fn entry_for_html(tx: &Connection, html: &str, name: &str) -> Result<String> {
    if let Some(id) = tx
        .query_row("SELECT id FROM signatures WHERE html=?1 ORDER BY created_at, rowid LIMIT 1", [html], |r| r.get(0))
        .optional()?
    {
        return Ok(id);
    }
    let id = new_id();
    let now = super::now_unix();
    tx.execute(
        "INSERT INTO signatures (id, name, html, source, created_at, updated_at) VALUES (?1,?2,?3,'manual',?4,?4)",
        params![id, name, html, now],
    )?;
    Ok(id)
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
            let sig = if n.signature_html.trim().is_empty() {
                None
            } else {
                Some(entry_for_html(tx, &n.signature_html, n.email.trim())?)
            };
            tx.execute(
                "INSERT INTO identities (id, account_id, email, name, signature_html, is_default, sig_new) \
                 VALUES (?1,?2,?3,?4,'',?5,?6)",
                params![id, n.account_id, n.email.trim(), n.name, make_default, sig],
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
            let sig = if n.signature_html.trim().is_empty() {
                None
            } else {
                Some(entry_for_html(tx, &n.signature_html, n.email.trim())?)
            };
            let added = tx.execute(
                "INSERT OR IGNORE INTO identities (id, account_id, email, name, signature_html, is_default, sig_new) \
                 VALUES (?1,?2,?3,?4,'',1,?5)",
                params![new_id(), n.account_id, n.email.trim(), n.name, sig],
            )?;
            Ok(added > 0)
        }))
    }

    /// Rename (email and account are fixed).
    pub fn identity_rename(&self, id: &str, name: &str) -> Result<Identity> {
        self.write(|tx| {
            if tx.execute("UPDATE identities SET name=?2 WHERE id=?1", params![id, name])? == 0 {
                return Err(AppDbError::NotFound { kind: "identity", id: id.into() });
            }
            get_in(tx, id)
        })
    }

    /// Name and one signature for new emails and replies (settings.json v1/v2, tests): the
    /// HTML is found in the library or saved there (named after the address); "" = none.
    pub fn identity_update(&self, id: &str, name: &str, signature_html: &str) -> Result<Identity> {
        self.write(|tx| {
            let cur = get_in(tx, id)?;
            let sig = if signature_html.trim().is_empty() {
                String::new()
            } else {
                entry_for_html(tx, signature_html, &cur.email)?
            };
            tx.execute(
                "UPDATE identities SET name=?2, sig_new=?3, sig_reply=NULL WHERE id=?1",
                params![id, name, sig],
            )?;
            get_in(tx, id)
        })
    }

    /// Default signatures of an identity. Entries must exist. `new`: None keeps the new-email
    /// choice as it is (including "never chosen", so a Gmail import may still assign one).
    pub fn identity_set_signatures(&self, id: &str, new: Option<&SigChoice>, reply: &ReplySigChoice) -> Result<Identity> {
        self.write(|tx| {
            get_in(tx, id)?;
            let exists = |sid: &str| -> Result<()> {
                let ok: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM signatures WHERE id=?1)", [sid], |r| r.get(0))?;
                if ok { Ok(()) } else { Err(AppDbError::NotFound { kind: "signature", id: sid.into() }) }
            };
            let n = match new {
                None => None,
                Some(SigChoice::None) => Some(String::new()),
                Some(SigChoice::Entry(s)) => {
                    exists(s)?;
                    Some(s.clone())
                }
            };
            let r = match reply {
                ReplySigChoice::SameAsNew => None,
                ReplySigChoice::None => Some(String::new()),
                ReplySigChoice::Entry(s) => {
                    exists(s)?;
                    Some(s.clone())
                }
            };
            match n {
                Some(n) => tx.execute("UPDATE identities SET sig_new=?2, sig_reply=?3 WHERE id=?1", params![id, n, r])?,
                None => tx.execute("UPDATE identities SET sig_reply=?2 WHERE id=?1", params![id, r])?,
            };
            get_in(tx, id)
        })
    }

    /// Gmail import: give an identity that never had a signature choice this entry (for new
    /// emails; replies follow). Returns whether it was assigned.
    pub fn identity_assign_if_unset(&self, id: &str, signature_id: &str) -> Result<bool> {
        self.write(|tx| {
            Ok(tx.execute(
                "UPDATE identities SET sig_new=?2 WHERE id=?1 AND sig_new IS NULL \
                 AND EXISTS(SELECT 1 FROM signatures WHERE id=?2)",
                params![id, signature_id],
            )? > 0)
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
                "SELECT {COLS} FROM {FROM} WHERE (?1 IS NULL OR i.account_id=?1) \
                 ORDER BY i.account_id, i.is_default DESC, i.rowid"
            ))?;
            Ok(s.query_map([account_id], from_row)?.collect::<rusqlite::Result<Vec<_>>>()?)
        })
    }

    pub fn identity_default(&self, account_id: &str) -> Result<Option<Identity>> {
        self.read(|c| {
            Ok(c.query_row(
                &format!("SELECT {COLS} FROM {FROM} WHERE i.account_id=?1 AND i.is_default=1"),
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
