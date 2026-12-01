//! Google + Microsoft OAuth (PKCE, system browser, loopback redirect). Owner: W2.
//! Scopes and endpoints: docs/engine-protocol.md §2 and tools/m0/m0common.py.
//!
//! - `pkce`      PKCE S256 + state
//! - `providers` endpoints, scope sets, authorize URLs, scope checks (mirror the M0 reference)
//! - `loopback`  127.0.0.1 (+[::1]) redirect receiver
//! - `flow`      the sign-in itself (exchange, profile, Microsoft IMAP/SMTP consent check)
//! - `config`    oauth-clients.json writer (non-secret) + Keychain key for the Google secret.
//!               W1 reads the same file via `accounts::OAuthClients` (same JSON shape).

pub mod commands;
pub mod config;
pub mod flow;
pub mod loopback;
pub mod pkce;
pub mod providers;

