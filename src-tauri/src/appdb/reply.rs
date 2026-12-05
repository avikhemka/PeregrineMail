//! Answer chips: the local reply memory (docs/answer-chips.md §6, §10, §11.2). Reply pairs (with
//! their FTS5 rows, written in the same transaction), his fact ledger, contact cards, who-handles-
//! what edges, chip events, edit lessons and `reply_state` (indexer cursors, calibration, the
//! prepare threshold). Everything here stays on this Mac; nothing is ever sent except the few
//! snippets a request lists.

use rusqlite::{OptionalExtension, Row, params};

use super::{AppDb, Result};

/// Reply pairs kept per account (newest win).
pub const MAX_PAIRS: i64 = 20_000;

#[derive(Debug, Clone, PartialEq, Default)]
pub struct ReplyPair {
    pub id: i64,
    pub account_id: String,
    pub thread_id: String,
    pub in_msg: String,
    pub out_msg: String,
    pub counterpart: String,
    pub domain: String,
    pub in_text: String,
    pub out_text: String,
    pub intent: String,
    pub thread_kind: String,
    pub lang: Option<String>,
    pub out_words: u32,
    pub reply_all: bool,
    pub latency_secs: Option<i64>,
    pub sent_at: i64,
}

const PAIR_COLS: &str = "id, account_id, thread_id, in_msg, out_msg, counterpart, domain, in_text, out_text, intent, \
    thread_kind, lang, out_words, reply_all, latency_secs, sent_at";

fn pair_row(r: &Row<'_>) -> rusqlite::Result<ReplyPair> {
    Ok(ReplyPair {
        id: r.get(0)?,
        account_id: r.get(1)?,
        thread_id: r.get(2)?,
        in_msg: r.get(3)?,
        out_msg: r.get(4)?,
        counterpart: r.get(5)?,
        domain: r.get(6)?,
        in_text: r.get(7)?,
        out_text: r.get(8)?,
        intent: r.get(9)?,
        thread_kind: r.get(10)?,
        lang: r.get(11)?,
        out_words: r.get(12)?,
        reply_all: r.get(13)?,
        latency_secs: r.get(14)?,
        sent_at: r.get(15)?,
    })
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct ReplyFact {
    pub id: i64,
    pub account_id: String,
    pub msg_id: String,
    pub counterpart: String,
    /// `amount` | `percent` | `date` | `time` | `docid` | …
    pub kind: String,
    /// The noun beside the value ("cap", "rate"), lower-cased.
    pub noun: Option<String>,
    pub value: String,
    pub norm: String,
    pub sentence: String,
    pub stated_at: i64,
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct ContactCard {
    pub account_id: String,
    pub addr: String,
    pub name: Option<String>,
    pub domain: String,
    pub greeting: Option<String>,
    pub greeting_share: Option<f64>,
    pub signoff: Option<String>,
    pub signoff_share: Option<f64>,
    pub lang: Option<String>,
    pub median_words: Option<u32>,
    pub length_bias: f64,
    pub formality: Option<f64>,
    pub reply_all_rate: Option<f64>,
    pub my_reply_rate: Option<f64>,
    /// JSON list of addresses.
    pub usual_cc: Option<String>,
    /// JSON `{intent: share}`.
    pub decisions: Option<String>,
    /// JSON list of terms.
    pub topics: Option<String>,
    pub n_replies: u32,
    pub last_at: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct OrgEdge {
    pub person: String,
    pub term: String,
    pub weight: f64,
    pub n: u32,
    pub last_at: i64,
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct ChipEventRow {
    pub id: i64,
    pub at: i64,
    pub account_id: String,
    pub thread_id: String,
    pub version: String,
    pub kind: String,
    pub chip_id: Option<String>,
    pub intent: Option<String>,
    pub rank: Option<u32>,
    pub n_shown: Option<u32>,
    pub p: Option<f64>,
    pub source: Option<String>,
    pub counterpart: Option<String>,
    pub domain: Option<String>,
    pub thread_kind: Option<String>,
    pub header_role: Option<String>,
    pub slot: Option<String>,
    pub answer: Option<String>,
    pub prepared_hit: Option<bool>,
    pub draft_text: Option<String>,
    pub sent_text: Option<String>,
    pub edit_ratio: Option<f64>,
    pub ms_pick_to_send: Option<i64>,
}

const EVENT_COLS: &str = "id, at, account_id, thread_id, version, kind, chip_id, intent, rank, n_shown, p, source, counterpart, \
    domain, thread_kind, header_role, slot, answer, prepared_hit, draft_text, sent_text, edit_ratio, ms_pick_to_send";

fn event_row(r: &Row<'_>) -> rusqlite::Result<ChipEventRow> {
    Ok(ChipEventRow {
        id: r.get(0)?,
        at: r.get(1)?,
        account_id: r.get(2)?,
        thread_id: r.get(3)?,
        version: r.get(4)?,
        kind: r.get(5)?,
        chip_id: r.get(6)?,
        intent: r.get(7)?,
        rank: r.get(8)?,
        n_shown: r.get(9)?,
        p: r.get(10)?,
        source: r.get(11)?,
        counterpart: r.get(12)?,
        domain: r.get(13)?,
        thread_kind: r.get(14)?,
        header_role: r.get(15)?,
        slot: r.get(16)?,
        answer: r.get(17)?,
        prepared_hit: r.get(18)?,
        draft_text: r.get(19)?,
        sent_text: r.get(20)?,
        edit_ratio: r.get(21)?,
        ms_pick_to_send: r.get(22)?,
    })
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct EditLesson {
    pub id: i64,
    pub at: i64,
    pub account_id: String,
    pub counterpart: Option<String>,
    pub intent: Option<String>,
    /// `span` | `banned` | `note` | `greeting` | `signoff`.
    pub kind: String,
    pub draft_span: Option<String>,
    pub final_span: Option<String>,
    pub n: u32,
    /// `active` | `removed` | `accepted` | `proposed`.
    pub state: String,
}

fn lesson_row(r: &Row<'_>) -> rusqlite::Result<EditLesson> {
    Ok(EditLesson {
        id: r.get(0)?,
        at: r.get(1)?,
        account_id: r.get(2)?,
        counterpart: r.get(3)?,
        intent: r.get(4)?,
        kind: r.get(5)?,
        draft_span: r.get(6)?,
        final_span: r.get(7)?,
        n: r.get(8)?,
        state: r.get(9)?,
    })
}

/// Counts for Settings → AI → Answer chips.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct MemoryCounts {
    pub pairs: u32,
    pub contacts: u32,
    pub facts: u32,
    pub events: u32,
}

impl AppDb {
    // ------------------------------------------------------------------ reply pairs

    /// Insert a pair and its FTS row in one transaction. Returns false when `out_msg` is
    /// already indexed. Keeps at most [`MAX_PAIRS`] per account (oldest go, FTS rows with them).
    pub fn reply_pair_put(&self, p: &ReplyPair) -> Result<bool> {
        self.write(|tx| {
            let n = tx.execute(
                "INSERT OR IGNORE INTO reply_pair (account_id, thread_id, in_msg, out_msg, counterpart, domain, in_text, out_text, \
                 intent, thread_kind, lang, out_words, reply_all, latency_secs, sent_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15)",
                params![
                    p.account_id,
                    p.thread_id,
                    p.in_msg,
                    p.out_msg,
                    p.counterpart,
                    p.domain,
                    p.in_text,
                    p.out_text,
                    p.intent,
                    p.thread_kind,
                    p.lang,
                    p.out_words,
                    p.reply_all,
                    p.latency_secs,
                    p.sent_at
                ],
            )?;
            if n == 0 {
                return Ok(false);
            }
            let id = tx.last_insert_rowid();
            tx.execute("INSERT INTO reply_pair_fts (rowid, in_text, out_text) VALUES (?1, ?2, ?3)", params![id, p.in_text, p.out_text])?;
            // Cap: delete the oldest beyond MAX_PAIRS for this account (FTS first, from the row).
            let mut st =
                tx.prepare_cached("SELECT id, in_text, out_text FROM reply_pair WHERE account_id = ?1 ORDER BY sent_at DESC, id DESC LIMIT -1 OFFSET ?2")?;
            let old: Vec<(i64, String, String)> =
                st.query_map(params![p.account_id, MAX_PAIRS], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?.collect::<rusqlite::Result<_>>()?;
            for (id, a, b) in old {
                tx.execute("INSERT INTO reply_pair_fts (reply_pair_fts, rowid, in_text, out_text) VALUES ('delete', ?1, ?2, ?3)", params![id, a, b])?;
                tx.execute("DELETE FROM reply_pair WHERE id = ?1", [id])?;
            }
            Ok(true)
        })
    }

    pub fn reply_pair_has(&self, out_msg: &str) -> Result<bool> {
        self.read(|c| Ok(c.prepare_cached("SELECT 1 FROM reply_pair WHERE out_msg = ?1")?.exists([out_msg])?))
    }

    /// FTS5 BM25 matches of `fts_query` over the incoming text (`in_text` weighted ×4, the reply
    /// ×1), best first: (pair, bm25 score; lower is better as SQLite reports it).
    pub fn reply_pair_search(&self, account_id: &str, fts_query: &str, limit: usize) -> Result<Vec<(ReplyPair, f64)>> {
        if fts_query.trim().is_empty() {
            return Ok(Vec::new());
        }
        self.read(|c| {
            let sql = format!(
                "SELECT {}, bm25(reply_pair_fts, 4.0, 1.0) AS s FROM reply_pair_fts JOIN reply_pair p ON p.id = reply_pair_fts.rowid \
                 WHERE reply_pair_fts MATCH ?1 AND p.account_id = ?2 ORDER BY s LIMIT ?3",
                PAIR_COLS.split(", ").map(|c| format!("p.{c}")).collect::<Vec<_>>().join(", ")
            );
            let mut st = c.prepare_cached(&sql)?;
            let rows = st.query_map(params![fts_query, account_id, limit as i64], |r| Ok((pair_row(r)?, r.get::<_, f64>(16)?)));
            match rows {
                Ok(rows) => Ok(rows.collect::<rusqlite::Result<Vec<_>>>().unwrap_or_default()),
                // A query FTS can't parse is no match, never an error on the hot path.
                Err(_) => Ok(Vec::new()),
            }
        })
    }

    /// The newest pairs with `counterpart` (or, with `domain`, anyone at that domain).
    pub fn reply_pairs_with(&self, account_id: &str, counterpart: Option<&str>, domain: Option<&str>, limit: usize) -> Result<Vec<ReplyPair>> {
        self.read(|c| {
            let (sql, key) = match (counterpart, domain) {
                (Some(cp), _) => (format!("SELECT {PAIR_COLS} FROM reply_pair WHERE account_id = ?1 AND counterpart = ?2 ORDER BY sent_at DESC LIMIT ?3"), cp),
                (None, Some(d)) => (format!("SELECT {PAIR_COLS} FROM reply_pair WHERE account_id = ?1 AND domain = ?2 ORDER BY sent_at DESC LIMIT ?3"), d),
                (None, None) => return Ok(Vec::new()),
            };
            let mut st = c.prepare_cached(&sql)?;
            let v = st.query_map(params![account_id, key, limit as i64], pair_row)?.collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(v)
        })
    }

    /// Pairs by id (in the order given).
    pub fn reply_pairs_by_id(&self, ids: &[i64]) -> Result<Vec<ReplyPair>> {
        self.read(|c| {
            let mut st = c.prepare_cached(&format!("SELECT {PAIR_COLS} FROM reply_pair WHERE id = ?1"))?;
            let mut out = Vec::new();
            for id in ids {
                if let Some(p) = st.query_row([id], pair_row).optional()? {
                    out.push(p);
                }
            }
            Ok(out)
        })
    }

    /// Domains he has answered mail from, with how many replies (look-alike reference).
    pub fn reply_pair_domains(&self, account_id: &str) -> Result<Vec<(String, u32)>> {
        self.read(|c| {
            let mut st = c.prepare_cached("SELECT domain, count(*) FROM reply_pair WHERE account_id = ?1 GROUP BY domain")?;
            let v = st.query_map([account_id], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(v)
        })
    }

    // ------------------------------------------------------------------ fact ledger

    pub fn reply_facts_put(&self, facts: &[ReplyFact]) -> Result<usize> {
        if facts.is_empty() {
            return Ok(0);
        }
        self.write(|tx| {
            let mut st = tx.prepare_cached(
                "INSERT INTO reply_fact (account_id, msg_id, counterpart, kind, noun, value, norm, sentence, stated_at) \
                 SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9 WHERE NOT EXISTS \
                 (SELECT 1 FROM reply_fact WHERE account_id = ?1 AND msg_id = ?2 AND kind = ?4 AND norm = ?7)",
            )?;
            let mut n = 0;
            for f in facts {
                n += st.execute(params![f.account_id, f.msg_id, f.counterpart, f.kind, f.noun, f.value, f.norm, f.sentence, f.stated_at])?;
            }
            Ok(n)
        })
    }

    /// Facts he stated about any of `nouns` or with any of `norms`, newest first.
    pub fn reply_facts_lookup(&self, account_id: &str, nouns: &[String], norms: &[String], limit: usize) -> Result<Vec<ReplyFact>> {
        self.read(|c| {
            let mut out: Vec<ReplyFact> = Vec::new();
            let map = |r: &Row<'_>| -> rusqlite::Result<ReplyFact> {
                Ok(ReplyFact {
                    id: r.get(0)?,
                    account_id: r.get(1)?,
                    msg_id: r.get(2)?,
                    counterpart: r.get(3)?,
                    kind: r.get(4)?,
                    noun: r.get(5)?,
                    value: r.get(6)?,
                    norm: r.get(7)?,
                    sentence: r.get(8)?,
                    stated_at: r.get(9)?,
                })
            };
            let cols = "id, account_id, msg_id, counterpart, kind, noun, value, norm, sentence, stated_at";
            let mut by_noun =
                c.prepare_cached(&format!("SELECT {cols} FROM reply_fact WHERE account_id = ?1 AND noun = ?2 ORDER BY stated_at DESC LIMIT ?3"))?;
            for n in nouns.iter().take(8) {
                for f in by_noun.query_map(params![account_id, n, limit as i64], map)? {
                    out.push(f?);
                }
            }
            let mut by_norm =
                c.prepare_cached(&format!("SELECT {cols} FROM reply_fact WHERE account_id = ?1 AND norm = ?2 ORDER BY stated_at DESC LIMIT ?3"))?;
            for n in norms.iter().take(12) {
                for f in by_norm.query_map(params![account_id, n, limit as i64], map)? {
                    out.push(f?);
                }
            }
            out.sort_by(|a, b| b.stated_at.cmp(&a.stated_at).then(a.id.cmp(&b.id)));
            out.dedup_by_key(|f| f.id);
            out.truncate(limit);
            Ok(out)
        })
    }

    // ------------------------------------------------------------------ contact cards

    pub fn contact_card_get(&self, account_id: &str, addr: &str) -> Result<Option<ContactCard>> {
        self.read(|c| {
            Ok(c.query_row(
                "SELECT account_id, addr, name, domain, greeting, greeting_share, signoff, signoff_share, lang, median_words, \
                 length_bias, formality, reply_all_rate, my_reply_rate, usual_cc, decisions, topics, n_replies, last_at \
                 FROM contact_card WHERE account_id = ?1 AND addr = ?2",
                params![account_id, addr],
                |r| {
                    Ok(ContactCard {
                        account_id: r.get(0)?,
                        addr: r.get(1)?,
                        name: r.get(2)?,
                        domain: r.get(3)?,
                        greeting: r.get(4)?,
                        greeting_share: r.get(5)?,
                        signoff: r.get(6)?,
                        signoff_share: r.get(7)?,
                        lang: r.get(8)?,
                        median_words: r.get(9)?,
                        length_bias: r.get(10)?,
                        formality: r.get(11)?,
                        reply_all_rate: r.get(12)?,
                        my_reply_rate: r.get(13)?,
                        usual_cc: r.get(14)?,
                        decisions: r.get(15)?,
                        topics: r.get(16)?,
                        n_replies: r.get(17)?,
                        last_at: r.get(18)?,
                    })
                },
            )
            .optional()?)
        })
    }

    pub fn contact_card_put(&self, k: &ContactCard) -> Result<()> {
        self.write(|tx| {
            tx.execute(
                "INSERT OR REPLACE INTO contact_card (account_id, addr, name, domain, greeting, greeting_share, signoff, signoff_share, \
                 lang, median_words, length_bias, formality, reply_all_rate, my_reply_rate, usual_cc, decisions, topics, n_replies, last_at) \
                 VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19)",
                params![
                    k.account_id,
                    k.addr,
                    k.name,
                    k.domain,
                    k.greeting,
                    k.greeting_share,
                    k.signoff,
                    k.signoff_share,
                    k.lang,
                    k.median_words,
                    k.length_bias,
                    k.formality,
                    k.reply_all_rate,
                    k.my_reply_rate,
                    k.usual_cc,
                    k.decisions,
                    k.topics,
                    k.n_replies,
                    k.last_at
                ],
            )?;
            Ok(())
        })
    }

    /// Every address he has a card for.
    pub fn contact_card_addrs(&self, account_id: &str) -> Result<Vec<String>> {
        self.read(|c| {
            let mut st = c.prepare_cached("SELECT addr FROM contact_card WHERE account_id = ?1")?;
            let v = st.query_map([account_id], |r| r.get(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(v)
        })
    }

    // ------------------------------------------------------------------ who handles what

    /// Add `w` to (person, term), decaying the old weight with a `half_life` (seconds) from its
    /// `last_at` to `at` first.
    pub fn org_edge_add(&self, account_id: &str, person: &str, terms: &[String], w: f64, at: i64, half_life: f64) -> Result<()> {
        if terms.is_empty() {
            return Ok(());
        }
        self.write(|tx| {
            let mut get = tx.prepare_cached("SELECT weight, n, last_at FROM org_edge WHERE account_id = ?1 AND person = ?2 AND term = ?3")?;
            let mut put = tx.prepare_cached("INSERT OR REPLACE INTO org_edge (account_id, person, term, weight, n, last_at) VALUES (?1,?2,?3,?4,?5,?6)")?;
            for t in terms {
                let old: Option<(f64, u32, i64)> = get.query_row(params![account_id, person, t], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).optional()?;
                let (weight, n, last) = match old {
                    Some((ow, n, last)) => {
                        let dt = (at - last).max(0) as f64;
                        (ow * 0.5f64.powf(dt / half_life) + w, n + 1, last.max(at))
                    }
                    None => (w, 1, at),
                };
                put.execute(params![account_id, person, t, weight, n, last])?;
            }
            Ok(())
        })
    }

    /// Edges for any of `terms`.
    pub fn org_edges_for(&self, account_id: &str, terms: &[String]) -> Result<Vec<OrgEdge>> {
        self.read(|c| {
            let mut st = c.prepare_cached("SELECT person, term, weight, n, last_at FROM org_edge WHERE account_id = ?1 AND term = ?2")?;
            let mut out = Vec::new();
            for t in terms.iter().take(24) {
                for e in st.query_map(params![account_id, t], |r| {
                    Ok(OrgEdge { person: r.get(0)?, term: r.get(1)?, weight: r.get(2)?, n: r.get(3)?, last_at: r.get(4)? })
                })? {
                    out.push(e?);
                }
            }
            Ok(out)
        })
    }

    // ------------------------------------------------------------------ chip events

    pub fn chip_event_add(&self, e: &ChipEventRow) -> Result<i64> {
        self.write(|tx| {
            tx.execute(
                "INSERT INTO chip_event (at, account_id, thread_id, version, kind, chip_id, intent, rank, n_shown, p, source, counterpart, \
                 domain, thread_kind, header_role, slot, answer, prepared_hit, draft_text, sent_text, edit_ratio, ms_pick_to_send) \
                 VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20,?21,?22)",
                params![
                    e.at,
                    e.account_id,
                    e.thread_id,
                    e.version,
                    e.kind,
                    e.chip_id,
                    e.intent,
                    e.rank,
                    e.n_shown,
                    e.p,
                    e.source,
                    e.counterpart,
                    e.domain,
                    e.thread_kind,
                    e.header_role,
                    e.slot,
                    e.answer,
                    e.prepared_hit,
                    e.draft_text,
                    e.sent_text,
                    e.edit_ratio,
                    e.ms_pick_to_send
                ],
            )?;
            Ok(tx.last_insert_rowid())
        })
    }

    /// Events of these kinds since `since`, newest first, at most `limit`.
    pub fn chip_events(&self, kinds: &[&str], since: i64, limit: usize) -> Result<Vec<ChipEventRow>> {
        self.read(|c| {
            let ph = (0..kinds.len()).map(|i| format!("?{}", i + 3)).collect::<Vec<_>>().join(",");
            let sql = format!("SELECT {EVENT_COLS} FROM chip_event WHERE at >= ?1 AND kind IN ({ph}) ORDER BY at DESC, id DESC LIMIT ?2");
            let mut st = c.prepare_cached(&sql)?;
            let mut args: Vec<rusqlite::types::Value> = vec![since.into(), (limit as i64).into()];
            args.extend(kinds.iter().map(|k| rusqlite::types::Value::from(k.to_string())));
            let v = st.query_map(rusqlite::params_from_iter(args), event_row)?.collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(v)
        })
    }

    /// Events for one thread (newest first).
    pub fn chip_events_for_thread(&self, thread_id: &str) -> Result<Vec<ChipEventRow>> {
        self.read(|c| {
            let mut st = c.prepare_cached(&format!("SELECT {EVENT_COLS} FROM chip_event WHERE thread_id = ?1 ORDER BY at DESC, id DESC LIMIT 200"))?;
            let v = st.query_map([thread_id], event_row)?.collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(v)
        })
    }

    /// Retention (§10.2): full draft / sent text older than `before` is dropped (aggregates stay).
    pub fn chip_events_strip_text(&self, before: i64) -> Result<usize> {
        self.write(|tx| {
            Ok(tx.execute(
                "UPDATE chip_event SET draft_text = NULL, sent_text = NULL, answer = NULL WHERE at < ?1 AND (draft_text IS NOT NULL OR sent_text IS NOT NULL OR answer IS NOT NULL)",
                [before],
            )?)
        })
    }

    // ------------------------------------------------------------------ edit lessons

    /// Add a lesson, or bump `n` of an identical one (same account, counterpart, kind, spans).
    pub fn edit_lesson_bump(&self, l: &EditLesson) -> Result<i64> {
        self.write(|tx| {
            let found: Option<i64> = tx
                .query_row(
                    "SELECT id FROM edit_lesson WHERE account_id = ?1 AND IFNULL(counterpart,'') = IFNULL(?2,'') AND kind = ?3 \
                     AND IFNULL(draft_span,'') = IFNULL(?4,'') AND IFNULL(final_span,'') = IFNULL(?5,'')",
                    params![l.account_id, l.counterpart, l.kind, l.draft_span, l.final_span],
                    |r| r.get(0),
                )
                .optional()?;
            match found {
                Some(id) => {
                    tx.execute("UPDATE edit_lesson SET n = n + ?2, at = ?3 WHERE id = ?1", params![id, l.n.max(1), l.at])?;
                    Ok(id)
                }
                None => {
                    tx.execute(
                        "INSERT INTO edit_lesson (at, account_id, counterpart, intent, kind, draft_span, final_span, n, state) \
                         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)",
                        params![l.at, l.account_id, l.counterpart, l.intent, l.kind, l.draft_span, l.final_span, l.n.max(1), l.state],
                    )?;
                    Ok(tx.last_insert_rowid())
                }
            }
        })
    }

    /// Lessons of `kind` (all accounts when `account_id` is None), newest first.
    pub fn edit_lessons(&self, account_id: Option<&str>, kind: Option<&str>, limit: usize) -> Result<Vec<EditLesson>> {
        self.read(|c| {
            let mut st = c.prepare_cached(
                "SELECT id, at, account_id, counterpart, intent, kind, draft_span, final_span, n, state FROM edit_lesson \
                 WHERE (?1 IS NULL OR account_id = ?1) AND (?2 IS NULL OR kind = ?2) ORDER BY at DESC, id DESC LIMIT ?3",
            )?;
            let v = st.query_map(params![account_id, kind, limit as i64], lesson_row)?.collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(v)
        })
    }

    pub fn edit_lesson_get(&self, id: i64) -> Result<Option<EditLesson>> {
        self.read(|c| {
            Ok(c.query_row(
                "SELECT id, at, account_id, counterpart, intent, kind, draft_span, final_span, n, state FROM edit_lesson WHERE id = ?1",
                [id],
                lesson_row,
            )
            .optional()?)
        })
    }

    pub fn edit_lesson_set_state(&self, id: i64, state: &str) -> Result<bool> {
        self.write(|tx| Ok(tx.execute("UPDATE edit_lesson SET state = ?2 WHERE id = ?1", params![id, state])? > 0))
    }

    // ------------------------------------------------------------------ state

    pub fn reply_state_get(&self, key: &str) -> Result<Option<String>> {
        self.read(|c| Ok(c.query_row("SELECT value FROM reply_state WHERE key = ?1", [key], |r| r.get(0)).optional()?))
    }

    pub fn reply_state_set(&self, key: &str, value: &str) -> Result<()> {
        self.write(|tx| {
            tx.execute("INSERT OR REPLACE INTO reply_state (key, value) VALUES (?1, ?2)", params![key, value])?;
            Ok(())
        })
    }

    pub fn reply_state_delete_prefix(&self, prefix: &str) -> Result<usize> {
        self.write(|tx| Ok(tx.execute("DELETE FROM reply_state WHERE substr(key, 1, length(?1)) = ?1", [prefix])?))
    }

    // ------------------------------------------------------------------ settings view, forget, rebuild

    pub fn reply_memory_counts(&self) -> Result<MemoryCounts> {
        self.read(|c| {
            let n = |sql: &str| -> rusqlite::Result<u32> { c.query_row(sql, [], |r| r.get(0)) };
            Ok(MemoryCounts {
                pairs: n("SELECT count(*) FROM reply_pair")?,
                contacts: n("SELECT count(*) FROM contact_card")?,
                facts: n("SELECT count(*) FROM reply_fact")?,
                events: n("SELECT count(*) FROM chip_event")?,
            })
        })
    }

    /// "Forget everything learned": events, lessons, priors and calibration.
    pub fn reply_forget_learned(&self) -> Result<()> {
        // Events, lessons, priors and calibration; what the cards learned from his edits (length
        // bias; corrected greetings come back from counts when the caller rebuilds the cards);
        // stored chip sets and prepared drafts, whose order and why-lines came from it all.
        self.write(|tx| {
            tx.execute_batch(
                "DELETE FROM chip_event; DELETE FROM edit_lesson; \
                 DELETE FROM reply_state WHERE substr(key, 1, 6) = 'learn:'; \
                 UPDATE contact_card SET length_bias = 1.0; \
                 DELETE FROM ai_cache WHERE kind = 'chips' OR substr(kind, 1, 6) = 'reply:';",
            )?;
            Ok(())
        })
    }

    /// Every contact card's (account, address, name): Settings' forget rebuilds them.
    pub fn contact_card_all(&self) -> Result<Vec<(String, String, Option<String>)>> {
        self.read(|c| {
            let mut st = c.prepare("SELECT account_id, addr, name FROM contact_card")?;
            let v = st.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(v)
        })
    }

    /// Delete `prefix`-keyed state whose value (unix seconds) is older than `before`.
    pub fn reply_state_prune_before(&self, prefix: &str, before: i64) -> Result<usize> {
        self.write(|tx| {
            Ok(tx.execute(
                "DELETE FROM reply_state WHERE substr(key, 1, length(?1)) = ?1 AND CAST(value AS INTEGER) < ?2",
                params![prefix, before],
            )?)
        })
    }

    /// `prefix`-keyed state rows (key, value).
    pub fn reply_state_prefix(&self, prefix: &str) -> Result<Vec<(String, String)>> {
        self.read(|c| {
            let mut st = c.prepare_cached("SELECT key, value FROM reply_state WHERE substr(key, 1, length(?1)) = ?1")?;
            let v = st.query_map([prefix], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(v)
        })
    }

    /// "Rebuild": drop the indexed memory (pairs, facts, cards, org map and the indexer
    /// cursors) so the indexer builds it again from mail. Learned state is kept.
    pub fn reply_memory_clear(&self) -> Result<()> {
        self.write(|tx| {
            tx.execute_batch(
                "DELETE FROM reply_pair; INSERT INTO reply_pair_fts (reply_pair_fts) VALUES ('delete-all'); \
                 DELETE FROM reply_fact; DELETE FROM contact_card; DELETE FROM org_edge; \
                 DELETE FROM reply_state WHERE substr(key, 1, 4) = 'idx:';",
            )?;
            Ok(())
        })
    }

    /// ACC-6 / AI switched off: every memory row of one account.
    pub fn reply_memory_delete_account(&self, account_id: &str) -> Result<usize> {
        self.write(|tx| Ok(purge_account(tx, account_id)?))
    }
}

/// Delete every reply-memory row of `account_id` (inside the caller's transaction).
pub(crate) fn purge_account(tx: &rusqlite::Transaction<'_>, account_id: &str) -> rusqlite::Result<usize> {
    let mut n = 0;
    {
        let mut st = tx.prepare("SELECT id, in_text, out_text FROM reply_pair WHERE account_id = ?1")?;
        let rows: Vec<(i64, String, String)> = st.query_map([account_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?.collect::<rusqlite::Result<_>>()?;
        for (id, a, b) in rows {
            tx.execute("INSERT INTO reply_pair_fts (reply_pair_fts, rowid, in_text, out_text) VALUES ('delete', ?1, ?2, ?3)", params![id, a, b])?;
        }
    }
    // The account's threads that have chip sets, prepared drafts or learned events: their
    // `ai_cache` rows (the sets hold thread text and excerpts of his replies) and their
    // thread-keyed state (kept drafts, failed calls) go too.
    let threads: Vec<String> = {
        let mut st = tx.prepare(
            "SELECT DISTINCT thread_id FROM ai_cache WHERE kind = 'chips' AND (CASE WHEN json_valid(meta) THEN json_extract(meta, '$.set.accountId') END) = ?1 \
             UNION SELECT DISTINCT thread_id FROM chip_event WHERE account_id = ?1 \
             UNION SELECT DISTINCT thread_id FROM reply_pair WHERE account_id = ?1",
        )?;
        st.query_map([account_id], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?
    };
    for t in &threads {
        n += tx.execute("DELETE FROM ai_cache WHERE thread_id = ?1 AND (kind = 'chips' OR substr(kind, 1, 6) = 'reply:')", [t])?;
        n += tx.execute("DELETE FROM reply_state WHERE key = ?1 OR substr(key, 1, length(?2)) = ?2", params![format!("chipsfail:{t}"), format!("kept:{t}:")])?;
    }
    for table in ["reply_pair", "reply_fact", "contact_card", "org_edge", "chip_event", "edit_lesson"] {
        n += tx.execute(&format!("DELETE FROM {table} WHERE account_id = ?1"), [account_id])?;
    }
    n += tx.execute("DELETE FROM reply_state WHERE substr(key, 1, length(?1)) = ?1", [format!("idx:{account_id}:")])?;
    Ok(n)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pair(acct: &str, out: &str, cp: &str, in_text: &str, at: i64) -> ReplyPair {
        ReplyPair {
            account_id: acct.into(),
            thread_id: format!("t-{out}"),
            in_msg: format!("i-{out}"),
            out_msg: out.into(),
            counterpart: cp.into(),
            domain: cp.split('@').nth(1).unwrap_or("").into(),
            in_text: in_text.into(),
            out_text: "Approved, please process.".into(),
            intent: "approve".into(),
            thread_kind: "approval".into(),
            out_words: 3,
            sent_at: at,
            ..Default::default()
        }
    }

    #[test]
    fn pairs_index_search_dedupe_and_purge() {
        let t = crate::appdb::testutil::open();
        assert!(t.db.reply_pair_put(&pair("a", "o1", "ravi@himal.example", "Please approve the urea PO-4471", 10)).unwrap());
        assert!(!t.db.reply_pair_put(&pair("a", "o1", "ravi@himal.example", "dup", 11)).unwrap(), "out_msg unique");
        assert!(t.db.reply_pair_put(&pair("a", "o2", "sita@himal.example", "Leave request for Friday", 12)).unwrap());
        assert!(t.db.reply_pair_put(&pair("b", "o3", "x@y.example", "urea again", 13)).unwrap());
        let hits = t.db.reply_pair_search("a", "urea", 5).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].0.out_msg, "o1");
        assert!(t.db.reply_pair_search("a", "\"unbalanced", 5).unwrap().is_empty(), "bad FTS syntax is no match");
        assert_eq!(t.db.reply_pairs_with("a", Some("ravi@himal.example"), None, 5).unwrap().len(), 1);
        assert_eq!(t.db.reply_pairs_with("a", None, Some("himal.example"), 5).unwrap().len(), 2);
        assert_eq!(t.db.reply_memory_counts().unwrap().pairs, 3);
        assert!(t.db.reply_memory_delete_account("a").unwrap() >= 2);
        assert!(t.db.reply_pair_search("a", "urea", 5).unwrap().is_empty());
        assert_eq!(t.db.reply_pair_search("b", "urea", 5).unwrap().len(), 1, "other account kept");
        t.db.reply_memory_clear().unwrap();
        assert_eq!(t.db.reply_memory_counts().unwrap().pairs, 0);
        assert!(t.db.reply_pair_search("b", "urea", 5).unwrap().is_empty(), "FTS cleared too");
    }

    #[test]
    fn facts_cards_edges_events_lessons_state() {
        let t = crate::appdb::testutil::open();
        let f = ReplyFact {
            account_id: "a".into(),
            msg_id: "m1".into(),
            counterpart: "ravi@x".into(),
            kind: "amount".into(),
            noun: Some("cap".into()),
            value: "4.5 lakh".into(),
            norm: "INR:450000".into(),
            sentence: "cap is 4.5 lakh for Q4".into(),
            stated_at: 5,
            ..Default::default()
        };
        assert_eq!(t.db.reply_facts_put(&[f.clone(), f.clone()]).unwrap(), 1, "same fact once");
        assert_eq!(t.db.reply_facts_lookup("a", &["cap".into()], &[], 6).unwrap().len(), 1);
        assert_eq!(t.db.reply_facts_lookup("a", &[], &["INR:450000".into()], 6).unwrap().len(), 1);
        let card = ContactCard {
            account_id: "a".into(),
            addr: "ravi@x".into(),
            domain: "x".into(),
            greeting: Some("Ravi ji,".into()),
            n_replies: 6,
            length_bias: 1.0,
            ..Default::default()
        };
        t.db.contact_card_put(&card).unwrap();
        assert_eq!(t.db.contact_card_get("a", "ravi@x").unwrap(), Some(card));
        let day = 86_400.0;
        t.db.org_edge_add("a", "sita@x", &["po".into()], 1.0, 0, 120.0 * day).unwrap();
        t.db.org_edge_add("a", "sita@x", &["po".into()], 1.0, (120.0 * day) as i64, 120.0 * day).unwrap();
        let e = t.db.org_edges_for("a", &["po".into()]).unwrap();
        assert!((e[0].weight - 1.5).abs() < 1e-9, "decayed by one half-life then +1: {}", e[0].weight);
        assert_eq!(e[0].n, 2);
        let id =
            t.db.chip_event_add(&ChipEventRow {
                at: 1,
                account_id: "a".into(),
                thread_id: "t".into(),
                version: "v".into(),
                kind: "sent".into(),
                draft_text: Some("x".into()),
                ..Default::default()
            })
            .unwrap();
        assert!(id > 0);
        assert_eq!(t.db.chip_events(&["sent"], 0, 10).unwrap().len(), 1);
        assert_eq!(t.db.chip_events_strip_text(2).unwrap(), 1);
        assert_eq!(t.db.chip_events(&["sent"], 0, 10).unwrap()[0].draft_text, None);
        let l = EditLesson {
            at: 1,
            account_id: "a".into(),
            kind: "banned".into(),
            draft_span: Some("kindly".into()),
            n: 1,
            state: "active".into(),
            ..Default::default()
        };
        let id1 = t.db.edit_lesson_bump(&l).unwrap();
        assert_eq!(t.db.edit_lesson_bump(&l).unwrap(), id1);
        assert_eq!(t.db.edit_lesson_get(id1).unwrap().unwrap().n, 2);
        assert!(t.db.edit_lesson_set_state(id1, "removed").unwrap());
        t.db.reply_state_set("learn:cal", "[]").unwrap();
        t.db.reply_state_set("idx:a:cursor", "5").unwrap();
        assert_eq!(t.db.reply_state_get("learn:cal").unwrap().as_deref(), Some("[]"));
        t.db.reply_forget_learned().unwrap();
        assert_eq!(t.db.reply_state_get("learn:cal").unwrap(), None);
        assert_eq!(t.db.reply_state_get("idx:a:cursor").unwrap().as_deref(), Some("5"), "forget keeps the index");
        assert_eq!(t.db.reply_memory_counts().unwrap().events, 0);
        assert!(t.db.edit_lessons(None, None, 10).unwrap().is_empty());
    }
}
