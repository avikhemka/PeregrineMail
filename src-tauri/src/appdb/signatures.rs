//! Signature library: saved signatures shared by every identity (docs/m1-design.md
//! "Signature library"). Identities name their defaults by id (`identities.sig_new`,
//! `identities.sig_reply`, see migration 5).

use rusqlite::{params, Connection, OptionalExtension, Row};
use serde::{Deserialize, Serialize};

use super::{new_id, now_unix, AppDb, AppDbError, Result};

pub const SOURCE_MANUAL: &str = "manual";
/// `gmail:<lowercased send-as address>`.
pub const SOURCE_GMAIL_PREFIX: &str = "gmail:";

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Signature {
    pub id: String,
    pub name: String,
    pub html: String,
    /// `manual` | `gmail:<sendAsEmail>`
    pub source: String,
    pub updated_at: i64,
    /// Identities using it (for new emails or replies), by id.
    #[serde(default)]
    pub used_by: Vec<String>,
}

const COLS: &str = "id, name, html, source, updated_at";

fn from_row(r: &Row) -> rusqlite::Result<Signature> {
    Ok(Signature {
        id: r.get("id")?,
        name: r.get("name")?,
        html: r.get("html")?,
        source: r.get("source")?,
        updated_at: r.get("updated_at")?,
        used_by: Vec::new(),
    })
}

fn used_by(c: &Connection, id: &str) -> Result<Vec<String>> {
    let mut s = c.prepare_cached("SELECT id FROM identities WHERE sig_new=?1 OR sig_reply=?1 ORDER BY rowid")?;
    Ok(s.query_map([id], |r| r.get(0))?.collect::<rusqlite::Result<Vec<String>>>()?)
}

fn get_in(c: &Connection, id: &str) -> Result<Signature> {
    let mut sig = c
        .query_row(&format!("SELECT {COLS} FROM signatures WHERE id=?1"), [id], from_row)
        .optional()?
        .ok_or_else(|| AppDbError::NotFound { kind: "signature", id: id.into() })?;
    sig.used_by = used_by(c, id)?;
    Ok(sig)
}

impl AppDb {
    /// Every saved signature, by name (case-insensitive), with the identities using it.
    pub fn signature_list(&self) -> Result<Vec<Signature>> {
        self.read(|c| {
            let mut s = c.prepare_cached(&format!("SELECT {COLS} FROM signatures ORDER BY name COLLATE NOCASE, rowid"))?;
            let mut list = s.query_map([], from_row)?.collect::<rusqlite::Result<Vec<_>>>()?;
            let mut u = c.prepare_cached(
                "SELECT sig, id FROM (SELECT sig_new AS sig, id, rowid AS r FROM identities WHERE sig_new <> '' \
                 UNION SELECT sig_reply, id, rowid FROM identities WHERE sig_reply <> '') ORDER BY r",
            )?;
            let pairs = u
                .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            for sig in &mut list {
                for (s, i) in &pairs {
                    if *s == sig.id && !sig.used_by.contains(i) {
                        sig.used_by.push(i.clone());
                    }
                }
            }
            Ok(list)
        })
    }

    pub fn signature_get(&self, id: &str) -> Result<Signature> {
        self.read(|c| get_in(c, id))
    }

    pub fn signature_by_source(&self, source: &str) -> Result<Option<Signature>> {
        self.read(|c| {
            let id: Option<String> = c
                .query_row("SELECT id FROM signatures WHERE source=?1 ORDER BY rowid LIMIT 1", [source], |r| r.get(0))
                .optional()?;
            id.map(|id| get_in(c, &id)).transpose()
        })
    }

    /// A manual entry holding exactly `html` (Gmail import adopts it rather than adding a copy).
    pub fn signature_manual_with_html(&self, html: &str) -> Result<Option<Signature>> {
        self.read(|c| {
            let id: Option<String> = c
                .query_row(
                    "SELECT id FROM signatures WHERE html=?1 AND source='manual' ORDER BY rowid LIMIT 1",
                    [html],
                    |r| r.get(0),
                )
                .optional()?;
            id.map(|id| get_in(c, &id)).transpose()
        })
    }

    pub fn signature_add(&self, name: &str, html: &str, source: &str) -> Result<Signature> {
        self.signature_insert(&new_id(), name, html, source)
    }

    /// Insert with a given id (settings.json import).
    pub fn signature_insert(&self, id: &str, name: &str, html: &str, source: &str) -> Result<Signature> {
        self.write(|tx| {
            let now = now_unix();
            tx.execute(
                "INSERT INTO signatures (id, name, html, source, created_at, updated_at) VALUES (?1,?2,?3,?4,?5,?5)",
                params![id, name, html, source, now],
            )
            .map_err(|e| match e {
                rusqlite::Error::SqliteFailure(f, _) if f.code == rusqlite::ErrorCode::ConstraintViolation => {
                    AppDbError::Conflict(format!("signature {id} already exists"))
                }
                e => e.into(),
            })?;
            get_in(tx, id)
        })
    }

    /// Change name and/or HTML (None = keep).
    pub fn signature_update(&self, id: &str, name: Option<&str>, html: Option<&str>) -> Result<Signature> {
        self.write(|tx| {
            let n = tx.execute(
                "UPDATE signatures SET name=COALESCE(?2, name), html=COALESCE(?3, html), updated_at=?4 WHERE id=?1",
                params![id, name, html, now_unix()],
            )?;
            if n == 0 {
                return Err(AppDbError::NotFound { kind: "signature", id: id.into() });
            }
            get_in(tx, id)
        })
    }

    pub fn signature_set_source(&self, id: &str, source: &str, name: Option<&str>) -> Result<Signature> {
        self.write(|tx| {
            let n = tx.execute(
                "UPDATE signatures SET source=?2, name=COALESCE(?3, name) WHERE id=?1",
                params![id, source, name],
            )?;
            if n == 0 {
                return Err(AppDbError::NotFound { kind: "signature", id: id.into() });
            }
            get_in(tx, id)
        })
    }

    /// Delete an entry. Identities using it fall back to no signature (by choice: a later
    /// Gmail import does not reassign them). Returns the identities that used it.
    pub fn signature_delete(&self, id: &str) -> Result<Vec<String>> {
        self.write(|tx| {
            let users = used_by(tx, id)?;
            tx.execute("UPDATE identities SET sig_new='' WHERE sig_new=?1", [id])?;
            tx.execute("UPDATE identities SET sig_reply='' WHERE sig_reply=?1", [id])?;
            if tx.execute("DELETE FROM signatures WHERE id=?1", [id])? == 0 {
                return Err(AppDbError::NotFound { kind: "signature", id: id.into() });
            }
            Ok(users)
        })
    }
}

#[cfg(test)]
mod tests {
    use crate::appdb::identities::{ReplySigChoice, SigChoice};
    use crate::appdb::{testutil, AppDbError, NewIdentity};

    fn ident(db: &crate::appdb::AppDb, email: &str, sig: &str) -> crate::appdb::Identity {
        db.identity_add(NewIdentity {
            account_id: "acc".into(),
            email: email.into(),
            name: "Me".into(),
            signature_html: sig.into(),
            is_default: false,
        })
        .unwrap()
    }

    #[test]
    fn crud_and_identity_defaults_with_reply_fallback() {
        let t = testutil::open();
        let db = &t.db;
        let a = db.signature_add("Work", "<p>Work</p>", "manual").unwrap();
        let b = db.signature_add("short", "<p>— A</p>", "manual").unwrap();
        assert_eq!(db.signature_list().unwrap().iter().map(|s| s.name.as_str()).collect::<Vec<_>>(), ["short", "Work"]);
        let u = db.signature_update(&a.id, Some("Work (long)"), None).unwrap();
        assert_eq!((u.name.as_str(), u.html.as_str()), ("Work (long)", "<p>Work</p>"));
        let u = db.signature_update(&a.id, None, Some("<p>Work 2</p>")).unwrap();
        assert_eq!(u.html, "<p>Work 2</p>");
        assert!(matches!(db.signature_update("nope", Some("x"), None), Err(AppDbError::NotFound { .. })));

        let me = ident(db, "me@x.com", "");
        assert_eq!((me.signature_html.as_str(), me.signature_chosen, me.reply_same_as_new), ("", false, true));
        // New emails: Work; replies: same as new.
        let me = db.identity_set_signatures(&me.id, Some(&SigChoice::Entry(a.id.clone())), &ReplySigChoice::SameAsNew).unwrap();
        assert_eq!((me.signature_html.as_str(), me.reply_signature_html.as_str()), ("<p>Work 2</p>", "<p>Work 2</p>"));
        assert_eq!(me.signature_id.as_deref(), Some(a.id.as_str()));
        // Replies: the short one.
        let me = db.identity_set_signatures(&me.id, Some(&SigChoice::Entry(a.id.clone())), &ReplySigChoice::Entry(b.id.clone())).unwrap();
        assert_eq!((me.signature_html.as_str(), me.reply_signature_html.as_str()), ("<p>Work 2</p>", "<p>— A</p>"));
        assert!(!me.reply_same_as_new);
        // Replies: none; new: none.
        let me = db.identity_set_signatures(&me.id, Some(&SigChoice::None), &ReplySigChoice::None).unwrap();
        assert_eq!((me.signature_html.as_str(), me.reply_signature_html.as_str(), me.signature_chosen), ("", "", true));
        assert!(db.identity_set_signatures(&me.id, Some(&SigChoice::Entry("missing".into())), &ReplySigChoice::SameAsNew).is_err());
        // Editing an entry changes every identity that uses it.
        db.identity_set_signatures(&me.id, Some(&SigChoice::Entry(a.id.clone())), &ReplySigChoice::SameAsNew).unwrap();
        db.signature_update(&a.id, None, Some("<p>Work 3</p>")).unwrap();
        assert_eq!(db.identity_get(&me.id).unwrap().reply_signature_html, "<p>Work 3</p>");
        let list = db.signature_list().unwrap();
        assert_eq!(list.iter().find(|s| s.id == a.id).unwrap().used_by, vec![me.id.clone()]);
        assert!(list.iter().find(|s| s.id == b.id).unwrap().used_by.is_empty());
    }

    #[test]
    fn delete_in_use_falls_back_to_none() {
        let t = testutil::open();
        let db = &t.db;
        let a = db.signature_add("A", "<p>A</p>", "manual").unwrap();
        let b = db.signature_add("B", "<p>B</p>", "manual").unwrap();
        let x = ident(db, "x@x.com", "");
        let y = ident(db, "y@x.com", "");
        db.identity_set_signatures(&x.id, Some(&SigChoice::Entry(a.id.clone())), &ReplySigChoice::SameAsNew).unwrap();
        db.identity_set_signatures(&y.id, Some(&SigChoice::Entry(b.id.clone())), &ReplySigChoice::Entry(a.id.clone())).unwrap();
        let users = db.signature_delete(&a.id).unwrap();
        assert_eq!(users, vec![x.id.clone(), y.id.clone()]);
        let x = db.identity_get(&x.id).unwrap();
        assert_eq!((x.signature_html.as_str(), x.reply_signature_html.as_str(), x.signature_chosen), ("", "", true));
        let y = db.identity_get(&y.id).unwrap();
        assert_eq!((y.signature_html.as_str(), y.reply_signature_html.as_str()), ("<p>B</p>", ""));
        assert!(!y.reply_same_as_new, "replies stay at none, not back to same-as-new");
        assert!(matches!(db.signature_delete(&a.id), Err(AppDbError::NotFound { .. })));
    }

    #[test]
    fn identity_add_and_update_share_entries_by_html() {
        let t = testutil::open();
        let db = &t.db;
        let x = ident(db, "x@x.com", "<p>Same</p>");
        let y = ident(db, "y@x.com", "<p>Same</p>");
        assert_eq!(x.signature_id, y.signature_id);
        assert_eq!(db.signature_list().unwrap().len(), 1);
        assert_eq!(db.signature_list().unwrap()[0].name, "x@x.com");
        let y = db.identity_update(&y.id, "Y", "<p>Other</p>").unwrap();
        assert_eq!((y.name.as_str(), y.signature_html.as_str()), ("Y", "<p>Other</p>"));
        assert_eq!(db.signature_list().unwrap().len(), 2);
        let y = db.identity_update(&y.id, "Y", "").unwrap();
        assert!(y.signature_chosen && y.signature_id.is_none());
        // Gmail assignment only fills an identity that never had a choice.
        let z = ident(db, "z@x.com", "");
        assert!(db.identity_assign_if_unset(&z.id, x.signature_id.as_deref().unwrap()).unwrap());
        assert!(!db.identity_assign_if_unset(&y.id, x.signature_id.as_deref().unwrap()).unwrap());
        assert!(!db.identity_assign_if_unset(&z.id, "missing").unwrap());
    }
}
