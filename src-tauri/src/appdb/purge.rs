//! ACC-6: removing an account deletes every app-DB row keyed by it, in one transaction.

use rusqlite::params;
use serde::Serialize;

use super::{AppDb, Result};

/// Rows deleted by [`AppDb::delete_account`], per table.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountPurge {
    pub drafts: usize,
    /// Every state, including scheduled, sending and confirm-pending.
    pub outbox: usize,
    pub snoozes: usize,
    pub follow_ups: usize,
    pub undo: usize,
    pub identities: usize,
    /// From rules that pointed at one of the account's identities.
    pub from_rules: usize,
    /// Answer chips' local reply memory (pairs, facts, cards, org edges, events, lessons).
    pub reply_memory: usize,
}

impl AccountPurge {
    pub fn total(&self) -> usize {
        self.drafts
            + self.outbox
            + self.snoozes
            + self.follow_ups
            + self.undo
            + self.identities
            + self.from_rules
            + self.reply_memory
    }
}

impl AppDb {
    /// Delete the account's drafts, outbox rows (all states), snoozes, follow-ups, undo
    /// history, identities and the From rules that point at those identities. One write
    /// transaction: either all of it goes or none. Other accounts' rows are untouched.
    pub fn delete_account(&self, account_id: &str) -> Result<AccountPurge> {
        self.write(|tx| {
            // From rules first (counted; the FK cascade would also remove them).
            let from_rules = tx.execute(
                "DELETE FROM from_rules WHERE identity_id IN (SELECT id FROM identities WHERE account_id = ?1)",
                params![account_id],
            )?;
            let del = |table: &str| tx.execute(&format!("DELETE FROM {table} WHERE account_id = ?1"), params![account_id]);
            // The AI spend log keeps the money spent, without the account it was spent for.
            tx.execute("UPDATE ai_usage SET account_id = NULL WHERE account_id = ?1", params![account_id])?;
            // Insights' mail history has no account column: removing an account rebuilds it
            // (docs/insights.md §5.3); its snapshots were painted from it.
            tx.execute("DELETE FROM mail_day", [])?;
            tx.execute("DELETE FROM insight_snapshot", [])?;
            tx.execute("DELETE FROM insight_state WHERE key = 'mail_hw'", [])?;
            Ok(AccountPurge {
                drafts: del("drafts")?,
                outbox: del("outbox")?,
                snoozes: del("snoozes")?,
                follow_ups: del("follow_ups")?,
                undo: del("undo_history")?,
                identities: del("identities")?,
                from_rules,
                reply_memory: super::reply::purge_account(tx, account_id)?,
            })
        })
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use crate::appdb::{NewIdentity, NewOutboxItem, NewSnooze, SendMode};

    fn seed(db: &crate::appdb::AppDb, acct: &str, n: i64) {
        db.draft_put(
            &format!("d-{acct}"),
            acct,
            &format!("<d-{acct}@x>"),
            &json!({"x": 1}),
            n,
        )
        .unwrap();
        for (i, mode) in [SendMode::At { at: n + 3600 }, SendMode::Now]
            .into_iter()
            .enumerate()
        {
            db.outbox_create(
                NewOutboxItem {
                    account_id: acct.into(),
                    header_message_id: format!("<o{i}-{acct}@x>"),
                    draft: json!({}),
                    attachments: vec![],
                    mode,
                },
                n,
            )
            .unwrap();
        }
        db.snooze_create(
            NewSnooze {
                account_id: acct.into(),
                thread_id: format!("t-{acct}"),
                until: n + 60,
                original_folder_ids: vec![],
                original_label_ids: vec![],
                if_no_reply: true,
            },
            n,
        )
        .unwrap();
        db.follow_up_set(acct, &format!("t-{acct}"), n + 60, true, None, n)
            .unwrap();
        db.undo_push("archive", Some(acct), &json!({}), n).unwrap();
        let ident = db
            .identity_add(NewIdentity {
                account_id: acct.into(),
                email: format!("{acct}@example.com"),
                name: "Me".into(),
                signature_html: String::new(),
                is_default: true,
            })
            .unwrap();
        db.from_rule_set(&format!("{acct}.example"), &ident.id)
            .unwrap();
    }

    #[test]
    fn delete_account_removes_every_row_of_that_account_only() {
        let t = crate::appdb::testutil::open();
        seed(&t.db, "gone", 1000);
        seed(&t.db, "kept", 1000);
        t.db.undo_push("archive", None, &json!({}), 1000).unwrap();

        let p = t.db.delete_account("gone").unwrap();
        assert_eq!(
            p,
            super::AccountPurge {
                drafts: 1,
                outbox: 2,
                snoozes: 1,
                follow_ups: 1,
                undo: 1,
                identities: 1,
                from_rules: 1,
                reply_memory: 0
            }
        );
        assert_eq!(p.total(), 8);

        let count = |sql: &str, acct: &str| -> i64 {
            t.db.read(|c| Ok(c.query_row(sql, [acct], |r| r.get(0))?))
                .unwrap()
        };
        for table in [
            "drafts",
            "outbox",
            "snoozes",
            "follow_ups",
            "undo_history",
            "identities",
        ] {
            assert_eq!(
                count(
                    &format!("SELECT COUNT(*) FROM {table} WHERE account_id = ?1"),
                    "gone"
                ),
                0,
                "{table}"
            );
            assert_eq!(
                count(
                    &format!("SELECT COUNT(*) FROM {table} WHERE account_id = ?1"),
                    "kept"
                ) > 0,
                true,
                "{table}"
            );
        }
        assert_eq!(t.db.from_rule_list().unwrap().len(), 1);
        assert_eq!(t.db.from_rule_list().unwrap()[0].domain, "kept.example");
        // Account-less undo entries stay.
        let anon: i64 =
            t.db.read(|c| {
                Ok(c.query_row(
                    "SELECT COUNT(*) FROM undo_history WHERE account_id IS NULL",
                    [],
                    |r| r.get(0),
                )?)
            })
            .unwrap();
        assert_eq!(anon, 1);
        // Idempotent.
        assert_eq!(t.db.delete_account("gone").unwrap().total(), 0);
    }
}
