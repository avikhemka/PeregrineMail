//! Q1: warm the core at launch, on a background thread started at the end of `setup`, so
//! the UI's first requests find their data built: the mailbox list, the inbox order
//! snapshot and its first page (SQLite and OS page caches), split membership and the first
//! split's first page. Never on the window's path; every step is best effort.

use std::sync::Arc;
use std::time::Instant;

use anyhow::Result;

use super::Db;
use crate::splits::SplitEngine;
use crate::types::View;

/// The list's first request: page 0, `PAGE_SIZE` rows (src/features/threads/useThreadPages.ts).
const FIRST_PAGE: u32 = 100;

pub fn start(db: Arc<Db>, splits: Arc<SplitEngine>, me: Vec<String>) {
    let spawned = std::thread::Builder::new().name("warm".into()).spawn(move || {
        if let Err(e) = run(&db, &splits, &me) {
            log::warn!("warm: {e:#}");
        }
    });
    if let Err(e) = spawned {
        log::warn!("warm: spawn: {e}");
    }
}

/// Timings of each step (ms), for the log and the tests.
#[derive(Debug, Default)]
pub struct Warmed {
    pub mailboxes: f64,
    pub first_page: f64,
    pub inbox_snapshot: f64,
    pub splits: f64,
    pub total: f64,
}

pub fn run(db: &Arc<Db>, splits: &SplitEngine, me: &[String]) -> Result<Option<Warmed>> {
    let t0 = Instant::now();
    let ms = |t: Instant| t.elapsed().as_secs_f64() * 1e3;
    let Some(version) = db.data_version()? else {
        log::info!("warm: mail DB not ready, nothing to warm");
        return Ok(None);
    };
    let mut w = Warmed::default();
    let t = Instant::now();
    db.mailboxes_list()?;
    w.mailboxes = ms(t);
    let inbox = View::Role { role: "inbox".into() };
    let t = Instant::now();
    db.threads_pages(&inbox, &[0], FIRST_PAGE, me, None)?;
    w.first_page = ms(t);
    let t = Instant::now();
    db.snapshot_for(&inbox, version)?;
    w.inbox_snapshot = ms(t);
    // Membership for every split (the UI opens the first split when splits are on).
    let t = Instant::now();
    let list = splits.list(db)?;
    if let Some(first) = list.first() {
        db.threads_pages(&View::Split { id: first.id.clone() }, &[0], FIRST_PAGE, me, None)?;
    }
    w.splits = ms(t);
    w.total = ms(t0);
    log::info!(
        "warm: {:.0} ms (mailboxes {:.1}, inbox page {:.1}, inbox snapshot {:.1}, splits {:.1})",
        w.total,
        w.mailboxes,
        w.first_page,
        w.inbox_snapshot,
        w.splits
    );
    Ok(Some(w))
}
