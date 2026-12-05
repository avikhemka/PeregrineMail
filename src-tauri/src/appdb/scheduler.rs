//! Due-item queries for the app scheduler (which owns timers and engine calls).

use serde::Serialize;

use super::{followups, outbox, snoozes, AppDb, FollowUp, OutboxItem, Result, Snooze};

/// Setting holding the Think later pile (`snooze::thinklater`): a JSON list of entries with
/// `resurfaceAt` / `backAt` (unix seconds or null).
pub const THINK_LATER_KEY: &str = "workflow.thinkLater";

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DueItems {
    /// held / scheduled sends whose `send_at <= now`: call `outbox_release`.
    pub sends_to_release: Vec<OutboxItem>,
    /// queued sends: call `outbox_mark_sending` then queue the SendDraftTask.
    pub sends_ready: Vec<OutboxItem>,
    /// active snoozes whose `until <= now`: move the thread back, then `snooze_wake`.
    pub snoozes: Vec<Snooze>,
    /// active follow-ups whose `due <= now`: show the reminder, then `follow_up_fire`.
    pub follow_ups: Vec<FollowUp>,
}

impl DueItems {
    pub fn is_empty(&self) -> bool {
        self.sends_to_release.is_empty()
            && self.sends_ready.is_empty()
            && self.snoozes.is_empty()
            && self.follow_ups.is_empty()
    }
}

impl AppDb {
    /// Everything due at `now`, each list oldest-due first. Read-only; one snapshot.
    pub fn due_items(&self, now: i64) -> Result<DueItems> {
        self.read(|c| {
            c.execute_batch("BEGIN")?;
            let r = (|| {
                Ok(DueItems {
                    sends_to_release: outbox::query(
                        c,
                        "state IN ('held','scheduled') AND send_at <= ?1 ORDER BY send_at, created_at",
                        [now],
                    )?,
                    sends_ready: outbox::query(c, "state = 'queued' ORDER BY updated_at, created_at", [])?,
                    snoozes: snoozes::query(c, "state='active' AND until <= ?1 ORDER BY until", [now])?,
                    follow_ups: followups::query(
                        c,
                        "state='active' AND COALESCE(hold_until, due) <= ?1 ORDER BY due",
                        [now],
                    )?,
                })
            })();
            c.execute_batch("COMMIT")?;
            r
        })
    }

    /// Earliest future time anything becomes due (for arming the next timer).
    /// `None` when nothing is pending. Already-due items give a time `<= now`.
    /// Think later's parked entries with a resurfacing time are read from their setting
    /// (`THINK_LATER_KEY`, docs/focus-mode.md §5).
    pub fn next_due_at(&self) -> Result<Option<i64>> {
        self.read(|c| {
            Ok(c.query_row(
                "SELECT MIN(t) FROM ( \
                   SELECT MIN(send_at) AS t FROM outbox WHERE state IN ('held','scheduled') \
                   UNION ALL SELECT MIN(auto_retry_at) FROM outbox WHERE state='failed' \
                   UNION ALL SELECT MIN(until) FROM snoozes WHERE state='active' \
                   UNION ALL SELECT MIN(COALESCE(hold_until, due)) FROM follow_ups WHERE state='active' \
                   UNION ALL SELECT MIN(json_extract(j.value, '$.resurfaceAt')) \
                     FROM settings s, json_each(s.value_json) j \
                     WHERE s.key = ?1 AND json_valid(s.value_json) AND json_type(s.value_json) = 'array' \
                       AND json_extract(j.value, '$.backAt') IS NULL)",
                [THINK_LATER_KEY],
                |r| r.get(0),
            )?)
        })
    }
}

#[cfg(test)]
mod tests {
    use crate::appdb::{testutil, NewOutboxItem, NewSnooze, SendMode};
    use serde_json::json;

    fn send(hmid: &str, mode: SendMode) -> NewOutboxItem {
        NewOutboxItem {
            account_id: "a".into(),
            header_message_id: hmid.into(),
            draft: json!({}),
            attachments: vec![],
            mode,
        }
    }

    #[test]
    fn due_items_and_next_due() {
        let t = testutil::open();
        let db = &t.db;
        assert!(db.due_items(1000).unwrap().is_empty());
        assert_eq!(db.next_due_at().unwrap(), None);

        let held = db.outbox_create(send("h", SendMode::UndoWindow { until: 105 }), 100).unwrap();
        let sched = db.outbox_create(send("s", SendMode::At { at: 500 }), 100).unwrap();
        let now_ = db.outbox_create(send("n", SendMode::Now), 100).unwrap();
        let sending = db.outbox_create(send("x", SendMode::Now), 100).unwrap();
        db.outbox_mark_sending(&sending.id, "t", 101).unwrap();
        let sn = db
            .snooze_create(
                NewSnooze {
                    account_id: "a".into(),
                    thread_id: "t1".into(),
                    until: 300,
                    original_folder_ids: vec![],
                    original_label_ids: vec![],
                    if_no_reply: true,
                },
                100,
            )
            .unwrap();
        let fu = db.follow_up_set("a", "t2", 200, true, None, 100).unwrap();

        assert_eq!(db.next_due_at().unwrap(), Some(105));

        let d = db.due_items(104).unwrap();
        assert!(d.sends_to_release.is_empty());
        assert_eq!(d.sends_ready.iter().map(|i| &i.id).collect::<Vec<_>>(), [&now_.id]);
        assert!(d.snoozes.is_empty() && d.follow_ups.is_empty());

        let d = db.due_items(300).unwrap();
        assert_eq!(d.sends_to_release.iter().map(|i| &i.id).collect::<Vec<_>>(), [&held.id]);
        assert_eq!(d.snoozes[0].id, sn.id);
        assert_eq!(d.follow_ups[0].id, fu.id);

        // acting on them removes them from the next query
        db.outbox_release(&held.id, 300).unwrap();
        db.snooze_wake(&sn.id, 300).unwrap();
        db.follow_up_fire(&fu.id, 300).unwrap();
        let d = db.due_items(300).unwrap();
        assert!(d.sends_to_release.is_empty() && d.snoozes.is_empty() && d.follow_ups.is_empty());
        assert_eq!(d.sends_ready.len(), 2);
        assert_eq!(db.next_due_at().unwrap(), Some(500));

        let d = db.due_items(500).unwrap();
        assert_eq!(d.sends_to_release[0].id, sched.id);
    }
}
