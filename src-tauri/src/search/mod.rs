//! Local mail search (PRD SRC-1/2): query text → parameterised SQL over the engine's
//! read-only mail DB → thread ids, newest first, across all accounts.
//!
//! ```ignore
//! let ids = search::search_thread_ids(&conn, "from:alice invoice is:unread", 50, 0)?;
//! ```
//! Grammar: `parser.rs`. SQL strategy: `compile.rs`. Design notes: docs/m1-design.md "Search".

// Not wired to a Tauri command yet; the bridge will call `search_thread_ids`.
#![allow(dead_code)]

pub mod ast;
pub mod compile;
pub mod dates;
pub mod lexer;
pub mod parser;

#[cfg(test)]
mod tests;

#[allow(unused_imports)]
pub use ast::{DateCmp, DateSpec, Mailbox, Node, Query, Role, Term, TextField};
pub use compile::{compile, Compiled, Ctx};
#[allow(unused_imports)]
pub use dates::Tz;
pub use parser::parse;

/// Parses `input`, compiles it and runs it. An empty query returns the newest threads.
pub fn search_thread_ids(
    conn: &rusqlite::Connection,
    input: &str,
    limit: u32,
    offset: u32,
) -> rusqlite::Result<Vec<String>> {
    run(conn, &compile(&parse(input), limit, offset, &Ctx::local_now()))
}

pub fn run(conn: &rusqlite::Connection, c: &Compiled) -> rusqlite::Result<Vec<String>> {
    // prepare_cached: the statement text repeats across keystrokes of the same shape.
    let mut stmt = conn.prepare_cached(&c.sql)?;
    let rows = stmt.query_map(rusqlite::params_from_iter(c.params.iter()), |r| r.get::<_, String>(0))?;
    rows.collect()
}
