//! Gmail signature import against a fake HTTP layer (no network, no Keychain).

use std::collections::VecDeque;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use parking_lot::Mutex;
use serde_json::json;

use super::token::GoogleCreds;
use super::*;
use crate::appdb::{AppDb, NewIdentity};

const ACC: &str = "acc-g";
const ME: &str = "me@example.com";
const RT: &str = "1//refresh-token-SECRET-value";
const SECRET: &str = "GOCSPX-client-secret-value";

#[derive(Debug, Clone, PartialEq)]
enum Req {
    Token(Vec<(String, String)>),
    Get(String),
}

/// Answers from a queue; records every request.
#[derive(Default)]
struct FakeHttp {
    answers: Mutex<VecDeque<Result<(u16, String), NetError>>>,
    seen: Mutex<Vec<Req>>,
    /// Runs when the sendAs request is made (e.g. the account is removed meanwhile).
    on_get: Mutex<Option<Box<dyn Fn() + Send>>>,
}

impl FakeHttp {
    fn push(&self, status: u16, body: serde_json::Value) {
        self.answers.lock().push_back(Ok((status, body.to_string())));
    }
    fn push_offline(&self) {
        self.answers.lock().push_back(Err(NetError::Offline));
    }
    fn token(&self, access: &str, ttl: u64) {
        self.push(200, json!({"access_token": access, "expires_in": ttl, "token_type": "Bearer"}));
    }
    fn next(&self) -> HttpFuture {
        let a = self.answers.lock().pop_front().expect("unexpected request");
        Box::pin(async move { a.map(|(status, body)| HttpResponse { status, body }) })
    }
    fn token_requests(&self) -> usize {
        self.seen.lock().iter().filter(|r| matches!(r, Req::Token(_))).count()
    }
}

impl Http for FakeHttp {
    fn post_form(&self, url: &str, form: Vec<(String, String)>) -> HttpFuture {
        assert_eq!(url, crate::oauth::providers::GOOGLE_TOKEN_URL);
        self.seen.lock().push(Req::Token(form));
        self.next()
    }
    fn get_bearer(&self, url: &str, bearer: &str) -> HttpFuture {
        assert_eq!(url, SEND_AS_URL);
        self.seen.lock().push(Req::Get(bearer.to_string()));
        if let Some(f) = self.on_get.lock().as_ref() {
            f();
        }
        self.next()
    }
}

#[derive(Default)]
struct FakeAccounts {
    removed: AtomicBool,
}

impl AccountSource for FakeAccounts {
    fn google_accounts(&self) -> Vec<GoogleAccount> {
        if self.removed.load(Ordering::SeqCst) {
            return vec![];
        }
        vec![GoogleAccount { id: ACC.into(), email: ME.into(), display_name: "Me Myself".into() }]
    }
    fn credentials(&self, _: &str) -> Result<GoogleCreds, ImportError> {
        Ok(GoogleCreds { client_id: "cid.apps.googleusercontent.com".into(), client_secret: SECRET.into(), refresh_token: RT.into() })
    }
}

#[derive(Default)]
struct Events(Mutex<Vec<ImportStatus>>);

impl ImportEvents for Events {
    fn status(&self, s: &ImportStatus) {
        self.0.lock().push(s.clone());
    }
}

struct T {
    _dir: tempfile::TempDir,
    db: Arc<AppDb>,
    settings: Arc<Settings>,
    http: Arc<FakeHttp>,
    events: Arc<Events>,
    accounts: Arc<FakeAccounts>,
    svc: Arc<SigImport>,
}

fn env() -> T {
    let dir = tempfile::tempdir().unwrap();
    let db = Arc::new(AppDb::open(&dir.path().join("peregrine.db")).unwrap());
    let settings = Settings::start(db.clone(), dir.path());
    let http = Arc::new(FakeHttp::default());
    let events = Arc::new(Events::default());
    let accounts = Arc::new(FakeAccounts::default());
    let svc = SigImport::new(db.clone(), settings.clone(), accounts.clone(), http.clone(), events.clone());
    T { _dir: dir, db, settings, http, events, accounts, svc }
}

fn account() -> GoogleAccount {
    FakeAccounts::default().google_accounts().remove(0)
}

fn entry(email: &str, sig: &str, primary: bool, status: &str) -> serde_json::Value {
    json!({"sendAsEmail": email, "displayName": "Display", "signature": sig, "isPrimary": primary,
           "isDefault": primary, "verificationStatus": status, "treatAsAlias": true})
}

fn sig_of(t: &T, email: &str) -> String {
    t.db.identity_list(Some(ACC)).unwrap().into_iter().find(|i| i.email.eq_ignore_ascii_case(email)).unwrap().signature_html
}

/// Edit the Gmail entry of `email` in the library (as Settings → Identities does).
fn set_sig(t: &T, email: &str, html: &str) {
    let e = t.db.signature_by_source(&source_of(email)).unwrap().expect("gmail entry");
    t.settings.signature_save(Some(&e.id), None, Some(html)).unwrap();
}

fn entry_of(t: &T, email: &str) -> Option<crate::appdb::Signature> {
    t.db.signature_by_source(&source_of(email)).unwrap()
}

#[test]
fn parse_maps_fields_and_verification() {
    let body = json!({"sendAs": [
        {"sendAsEmail": "me@example.com", "displayName": "Me", "signature": "<b>Me</b>", "isPrimary": true, "isDefault": true},
        {"sendAsEmail": "alias@example.com", "signature": "", "verificationStatus": "accepted"},
        {"sendAsEmail": "pending@example.com", "verificationStatus": "pending"},
        {"sendAsEmail": "not-an-address"},
    ]})
    .to_string();
    let v = parse_send_as(&body).unwrap();
    assert_eq!(v.len(), 3);
    assert_eq!(v[0], SendAs { email: "me@example.com".into(), display_name: "Me".into(), signature: "<b>Me</b>".into(), is_primary: true, is_default: true, verified: true });
    assert!(v[1].verified && !v[1].is_primary && v[1].display_name.is_empty());
    assert!(!v[2].verified);
    assert!(parse_send_as("{}").unwrap().is_empty());
    assert_eq!(parse_send_as("<html>").unwrap_err().code, "bad-response");
}

#[test]
fn apply_updates_own_identity_and_adds_verified_aliases() {
    let t = env();
    let entries = parse_send_as(
        &json!({"sendAs": [
            entry(ME, r#"<div>Me<script>alert(1)</script><img src="https://ci3.googleusercontent.com/logo.png" onerror="x()"></div>"#, true, ""),
            entry("Alias@Example.com", "<i>Alias sig</i>", false, "accepted"),
            entry("pending@example.com", "<i>P</i>", false, "pending"),
        ]})
        .to_string(),
    )
    .unwrap();
    let mut st = StoredState::default();
    // The account has no identity yet (import right after sign-in): it is seeded.
    let r = apply(&t.db, &t.settings, &account(), &entries, false, &mut st).unwrap();
    assert_eq!(r.updated, vec![ME.to_string(), "alias@example.com".to_string()], "one library entry per send-as signature");
    assert_eq!(r.created, vec!["alias@example.com".to_string()]);
    assert_eq!(r.assigned, vec![ME.to_string(), "alias@example.com".to_string()], "both had no signature yet");
    assert_eq!(r.skipped, vec!["pending@example.com".to_string()]);
    let own = sig_of(&t, ME);
    assert!(!own.contains("script") && !own.contains("onerror"), "sanitised: {own}");
    assert!(own.contains(r#"src="https://ci3.googleusercontent.com/logo.png""#), "hosted image kept as a link: {own}");
    let ids = t.db.identity_list(Some(ACC)).unwrap();
    assert_eq!(ids.len(), 2);
    let alias = ids.iter().find(|i| i.email == "alias@example.com").unwrap();
    assert_eq!((alias.name.as_str(), alias.signature_html.as_str(), alias.is_default), ("Display", "<i>Alias sig</i>", false));
    assert!(ids.iter().find(|i| i.email == ME).unwrap().is_default);
    // In the library, named after the address, sourced from Gmail.
    let lib = t.db.signature_list().unwrap();
    assert_eq!(lib.iter().map(|s| (s.name.as_str(), s.source.as_str())).collect::<Vec<_>>(), [("Gmail · alias@example.com", "gmail:alias@example.com"), ("Gmail · me@example.com", "gmail:me@example.com")]);
    assert_eq!(alias.signature_id.as_deref(), Some(lib[0].id.as_str()));
    assert!(alias.reply_same_as_new);
    // Hashes recorded per address; settings.json lists the alias.
    assert_eq!(st.identities[ME].hash, sig_hash(&own));
    assert_eq!(st.identities["alias@example.com"].hash, sig_hash("<i>Alias sig</i>"));
    assert!(std::fs::read_to_string(t.settings.path()).unwrap().contains("alias@example.com"));
    // Running it again changes nothing.
    let r = apply(&t.db, &t.settings, &account(), &entries, false, &mut st).unwrap();
    assert!(r.updated.is_empty() && r.created.is_empty() && r.kept_local.is_empty() && r.assigned.is_empty());
    assert_eq!(t.db.signature_list().unwrap().len(), 2);
}

#[test]
fn automatic_import_keeps_local_edits_manual_overwrites() {
    let t = env();
    let mut st = StoredState::default();
    let gmail = |sig: &str| vec![SendAs { email: ME.into(), signature: sig.into(), is_primary: true, verified: true, ..Default::default() }];
    apply(&t.db, &t.settings, &account(), &gmail("<p>v1</p>"), false, &mut st).unwrap();
    assert_eq!(sig_of(&t, ME), "<p>v1</p>");

    // Untouched locally: an automatic import follows Gmail.
    let r = apply(&t.db, &t.settings, &account(), &gmail("<p>v2</p>"), false, &mut st).unwrap();
    assert_eq!(r.updated.len(), 1);
    assert_eq!(sig_of(&t, ME), "<p>v2</p>");

    // Edited here: kept, and the state says Gmail's differs.
    set_sig(&t, ME, "<p>mine</p>");
    let r = apply(&t.db, &t.settings, &account(), &gmail("<p>v3</p>"), false, &mut st).unwrap();
    assert_eq!(r.kept_local, vec![ME.to_string()]);
    assert_eq!(sig_of(&t, ME), "<p>mine</p>");
    assert!(st.identities[ME].gmail_differs);
    assert_eq!(st.identities[ME].hash, sig_hash("<p>v2</p>"), "still the last imported one");

    // Manual refresh with overwrite replaces it.
    let r = apply(&t.db, &t.settings, &account(), &gmail("<p>v3</p>"), true, &mut st).unwrap();
    assert_eq!(r.updated.len(), 1);
    assert_eq!(sig_of(&t, ME), "<p>v3</p>");
    assert!(!st.identities[ME].gmail_differs);

    // Cleared here after an import is an edit too: an automatic import leaves it empty.
    set_sig(&t, ME, "");
    apply(&t.db, &t.settings, &account(), &gmail("<p>v4</p>"), false, &mut st).unwrap();
    assert_eq!(sig_of(&t, ME), "");
}

#[test]
fn signature_typed_before_any_import_is_kept_and_gmails_is_saved_unassigned() {
    let t = env();
    t.db.identity_add(NewIdentity { account_id: ACC.into(), email: ME.into(), name: "Me".into(), signature_html: "<p>typed</p>".into(), is_default: true }).unwrap();
    let mut st = StoredState::default();
    let e = vec![SendAs { email: ME.into(), signature: "<p>gmail</p>".into(), is_primary: true, verified: true, ..Default::default() }];
    let r = apply(&t.db, &t.settings, &account(), &e, false, &mut st).unwrap();
    assert_eq!(r.updated, vec![ME.to_string()], "Gmail's is in the library");
    assert!(r.assigned.is_empty(), "the user's choice is never reassigned");
    assert_eq!(sig_of(&t, ME), "<p>typed</p>");
    assert_eq!(entry_of(&t, ME).unwrap().html, "<p>gmail</p>");
    assert_eq!(t.db.signature_list().unwrap().len(), 2);
    // "None" chosen on purpose is a choice too.
    let t = env();
    t.db.identity_seed(NewIdentity { account_id: ACC.into(), email: ME.into(), name: "Me".into(), signature_html: String::new(), is_default: true }).unwrap();
    let me = t.db.identity_list(Some(ACC)).unwrap().remove(0);
    t.settings.identity_set_signatures(&me.id, None, "same", false).unwrap();
    let mut st = StoredState::default();
    let r = apply(&t.db, &t.settings, &account(), &e, false, &mut st).unwrap();
    assert!(r.assigned.is_empty());
    assert_eq!(sig_of(&t, ME), "");
}

#[test]
fn migrated_signature_with_the_same_html_is_adopted_not_copied() {
    let t = env();
    // Migration 5 put the earlier Gmail import into the library as a manual entry named after the address.
    t.db.identity_add(NewIdentity { account_id: ACC.into(), email: ME.into(), name: "Me".into(), signature_html: "<p>gmail</p>".into(), is_default: true }).unwrap();
    let mut st = StoredState::default();
    // The old (pre-library) import record.
    st.identities.insert(ME.into(), IdentityImport { hash: sig_hash("<p>gmail</p>"), gmail_differs: false, library: false });
    let e = vec![SendAs { email: ME.into(), signature: "<p>gmail</p>".into(), is_primary: true, verified: true, ..Default::default() }];
    let r = apply(&t.db, &t.settings, &account(), &e, false, &mut st).unwrap();
    assert!(r.updated.is_empty() && r.kept_local.is_empty(), "{r:?}");
    let lib = t.db.signature_list().unwrap();
    assert_eq!(lib.len(), 1, "no duplicate");
    assert_eq!((lib[0].name.as_str(), lib[0].source.as_str()), ("Gmail · me@example.com", "gmail:me@example.com"));
    assert!(st.identities[ME].library);
    // From now on it follows Gmail like any imported entry.
    let e2 = vec![SendAs { email: ME.into(), signature: "<p>gmail 2</p>".into(), is_primary: true, verified: true, ..Default::default() }];
    apply(&t.db, &t.settings, &account(), &e2, false, &mut st).unwrap();
    assert_eq!(sig_of(&t, ME), "<p>gmail 2</p>");
}

#[test]
fn migrated_import_follows_gmail_after_it_changed_there() {
    for overwrite in [false, true] {
        let t = env();
        // Before the library: Gmail's S1 was imported into the identity; migration 5 made it a manual entry.
        t.db.identity_add(NewIdentity { account_id: ACC.into(), email: ME.into(), name: "Me".into(), signature_html: "<p>S1</p>".into(), is_default: true }).unwrap();
        // A Microsoft 365 identity picked that entry.
        t.db.identity_seed(NewIdentity { account_id: "acc-ms".into(), email: "me@ms.example".into(), name: "Me".into(), signature_html: String::new(), is_default: true }).unwrap();
        let ms = t.db.identity_list(Some("acc-ms")).unwrap().remove(0);
        let migrated = t.db.signature_list().unwrap().remove(0);
        t.settings.identity_set_signatures(&ms.id, Some(&migrated.id), "same", false).unwrap();
        let mut st = StoredState::default();
        st.identities.insert(ME.into(), IdentityImport { hash: sig_hash("<p>S1</p>"), gmail_differs: false, library: false });
        // Changed in Gmail since; then an automatic import or "Refresh from Gmail".
        let e = vec![SendAs { email: ME.into(), signature: "<p>S2</p>".into(), is_primary: true, verified: true, ..Default::default() }];
        let r = apply(&t.db, &t.settings, &account(), &e, overwrite, &mut st).unwrap();
        assert_eq!(r.updated, vec![ME.to_string()], "{r:?}");
        assert_eq!(sig_of(&t, ME), "<p>S2</p>");
        assert_eq!(t.db.identity_get(&ms.id).unwrap().signature_html, "<p>S2</p>");
        let lib = t.db.signature_list().unwrap();
        assert_eq!(lib.len(), 1, "adopted, no second entry");
        assert_eq!((lib[0].id.as_str(), lib[0].source.as_str(), lib[0].name.as_str()), (migrated.id.as_str(), "gmail:me@example.com", "Gmail · me@example.com"));
        assert_eq!(st.identities[ME], IdentityImport { hash: sig_hash("<p>S2</p>"), gmail_differs: false, library: true });
    }
}

#[test]
fn migrated_import_edited_since_is_kept_and_gmails_is_added() {
    let t = env();
    t.db.identity_add(NewIdentity { account_id: ACC.into(), email: ME.into(), name: "Me".into(), signature_html: "<p>mine</p>".into(), is_default: true }).unwrap();
    let mut st = StoredState::default();
    st.identities.insert(ME.into(), IdentityImport { hash: sig_hash("<p>S1</p>"), gmail_differs: false, library: false });
    let e = vec![SendAs { email: ME.into(), signature: "<p>S2</p>".into(), is_primary: true, verified: true, ..Default::default() }];
    apply(&t.db, &t.settings, &account(), &e, true, &mut st).unwrap();
    assert_eq!(sig_of(&t, ME), "<p>mine</p>", "the local edit is the user's");
    assert_eq!(entry_of(&t, ME).unwrap().html, "<p>S2</p>");
    assert_eq!(t.db.signature_list().unwrap().len(), 2);
}

#[test]
fn imported_entry_deleted_here_is_not_recreated() {
    let t = env();
    let mut st = StoredState::default();
    let e = vec![SendAs { email: ME.into(), signature: "<p>me</p>".into(), is_primary: true, verified: true, ..Default::default() }];
    apply(&t.db, &t.settings, &account(), &e, false, &mut st).unwrap();
    let id = entry_of(&t, ME).unwrap().id;
    assert_eq!(t.settings.signature_delete(&id).unwrap().len(), 1, "it was in use");
    assert_eq!(sig_of(&t, ME), "", "the identity falls back to none");
    for overwrite in [false, true] {
        let r = apply(&t.db, &t.settings, &account(), &e, overwrite, &mut st).unwrap();
        assert_eq!(r.skipped, vec![ME.to_string()]);
        assert!(entry_of(&t, ME).is_none(), "tombstone");
        assert_eq!(sig_of(&t, ME), "");
    }
    save_state(&t.db, ACC, &st);
    let s = t.svc.status(ACC);
    assert!(s.edited_locally.is_empty() && s.gmail_differs.is_empty());
}

#[test]
fn one_imported_signature_can_be_used_by_other_identities() {
    let t = env();
    let mut st = StoredState::default();
    let e = vec![SendAs { email: ME.into(), signature: "<p>me</p>".into(), is_primary: true, verified: true, ..Default::default() }];
    apply(&t.db, &t.settings, &account(), &e, false, &mut st).unwrap();
    // A Microsoft 365 identity (no import there) picks the Gmail one, for replies only.
    t.db.identity_seed(NewIdentity { account_id: "acc-ms".into(), email: "me@ms.example".into(), name: "Me".into(), signature_html: String::new(), is_default: true }).unwrap();
    let ms = t.db.identity_list(Some("acc-ms")).unwrap().remove(0);
    let entry = entry_of(&t, ME).unwrap();
    let ms = t.settings.identity_set_signatures(&ms.id, None, &entry.id, false).unwrap();
    assert_eq!((ms.signature_html.as_str(), ms.reply_signature_html.as_str()), ("", "<p>me</p>"));
    // Gmail changes it: both follow.
    let e2 = vec![SendAs { email: ME.into(), signature: "<p>me v2</p>".into(), is_primary: true, verified: true, ..Default::default() }];
    apply(&t.db, &t.settings, &account(), &e2, false, &mut st).unwrap();
    assert_eq!(t.db.identity_get(&ms.id).unwrap().reply_signature_html, "<p>me v2</p>");
    assert_eq!(sig_of(&t, ME), "<p>me v2</p>");
}

#[test]
fn local_only_alias_is_not_reported_as_edited() {
    let t = env();
    let mut st = StoredState::default();
    let e = vec![SendAs { email: ME.into(), signature: "<p>gmail</p>".into(), is_primary: true, verified: true, ..Default::default() }];
    apply(&t.db, &t.settings, &account(), &e, false, &mut st).unwrap();
    save_state(&t.db, ACC, &st);
    // Added by hand here, not a Gmail send-as: a refresh never touches it.
    t.settings.identity_save(None, ACC, "sales@example.com", "Sales", Some("<p>sales sig</p>")).unwrap();
    let s = t.svc.status(ACC);
    assert!(s.edited_locally.is_empty(), "{:?}", s.edited_locally);
    assert!(s.gmail_differs.is_empty());
    // Editing the imported one is reported.
    set_sig(&t, ME, "<p>mine</p>");
    assert_eq!(t.svc.status(ACC).edited_locally, vec![ME.to_string()]);
}

#[test]
fn alias_removed_here_is_not_recreated_by_a_refresh() {
    let t = env();
    let mut st = StoredState::default();
    let e = vec![
        SendAs { email: ME.into(), signature: "<p>me</p>".into(), is_primary: true, verified: true, ..Default::default() },
        SendAs { email: "old-brand@example.com".into(), signature: "<p>old</p>".into(), verified: true, ..Default::default() },
    ];
    let r = apply(&t.db, &t.settings, &account(), &e, false, &mut st).unwrap();
    assert_eq!(r.created, vec!["old-brand@example.com".to_string()]);
    let alias = t.db.identity_list(Some(ACC)).unwrap().into_iter().find(|i| i.email == "old-brand@example.com").unwrap();
    t.settings.identity_delete(&alias.id, &[ME.to_string()]).unwrap();
    for overwrite in [false, true] {
        let r = apply(&t.db, &t.settings, &account(), &e, overwrite, &mut st).unwrap();
        assert!(r.created.is_empty(), "{r:?}");
        assert_eq!(r.skipped, vec!["old-brand@example.com".to_string()]);
    }
    assert_eq!(t.db.identity_list(Some(ACC)).unwrap().len(), 1);
    // Added back by hand: a (manual) refresh gives it its saved Gmail signature again.
    t.settings.identity_save(None, ACC, "old-brand@example.com", "Old", None).unwrap();
    let r = apply(&t.db, &t.settings, &account(), &e, true, &mut st).unwrap();
    assert_eq!(r.assigned, vec!["old-brand@example.com".to_string()]);
    assert_eq!(sig_of(&t, "old-brand@example.com"), "<p>old</p>");
}

#[tokio::test(flavor = "multi_thread")]
async fn account_removed_during_the_fetch_gets_nothing_written_back() {
    let t = env();
    t.http.token("ya29.a", 3600);
    t.http.push(200, json!({"sendAs": [entry(ME, "<p>Hi</p>", true, ""), entry("alias@example.com", "", false, "accepted")]}));
    // The purge runs while Gmail answers: the account leaves `active()` first.
    let (accounts, db) = (t.accounts.clone(), t.db.clone());
    *t.http.on_get.lock() = Some(Box::new(move || {
        accounts.removed.store(true, Ordering::SeqCst);
        db.setting_delete(&state_key(ACC)).unwrap();
    }));
    let e = t.svc.import(ACC, false).await.unwrap_err();
    assert_eq!(e.code, "not-found");
    assert!(t.db.identity_list(Some(ACC)).unwrap().is_empty(), "no identity re-created");
    assert_eq!(t.db.setting_get::<StoredState>(&state_key(ACC)).unwrap(), None, "no state row re-created");
}

#[test]
fn account_removed_deletes_what_a_finished_import_wrote() {
    use crate::accounts::purge::AccountDataOwner;
    let t = env();
    let mut st = StoredState::default();
    let e = vec![SendAs { email: ME.into(), signature: "<p>me</p>".into(), is_primary: true, verified: true, ..Default::default() }];
    apply(&t.db, &t.settings, &account(), &e, false, &mut st).unwrap();
    save_state(&t.db, ACC, &st);
    t.svc.account_removed(ACC);
    assert!(t.db.identity_list(Some(ACC)).unwrap().is_empty());
    assert_eq!(t.db.setting_get::<StoredState>(&state_key(ACC)).unwrap(), None);
}

#[tokio::test]
async fn import_end_to_end_reuses_the_cached_token() {
    let t = env();
    let send_as = json!({"sendAs": [entry(ME, "<p>Hi</p>", true, "")]});
    t.http.token("ya29.access-1", 3600);
    t.http.push(200, send_as.clone());
    let s = t.svc.import(ACC, false).await.unwrap();
    assert_eq!(s.state, "ok");
    assert!(s.last_imported_at.is_some() && s.error.is_none());
    assert_eq!((s.updated, s.created), (1, 0));
    assert_eq!(sig_of(&t, ME), "<p>Hi</p>");
    // The refresh grant carried the account's client and token.
    match &t.http.seen.lock()[0] {
        Req::Token(form) => {
            let f: std::collections::HashMap<_, _> = form.iter().cloned().collect();
            assert_eq!(f["grant_type"], "refresh_token");
            assert_eq!(f["refresh_token"], RT);
            assert_eq!(f["client_secret"], SECRET);
        }
        other => panic!("{other:?}"),
    }
    assert_eq!(t.http.seen.lock()[1], Req::Get("ya29.access-1".into()));

    // Second import: the access token is reused, no new exchange.
    t.http.push(200, send_as);
    t.svc.import(ACC, true).await.unwrap();
    assert_eq!(t.http.token_requests(), 1);
    assert_eq!(t.http.seen.lock()[2], Req::Get("ya29.access-1".into()));
    // Events: running, then done, per import.
    let ev = t.events.0.lock();
    assert_eq!(ev.iter().map(|e| e.state).collect::<Vec<_>>(), ["running", "ok", "running", "ok"]);
    assert!(t.svc.never_imported().is_empty());
}

#[tokio::test]
async fn expired_or_refused_access_token_is_exchanged_again() {
    let t = env();
    let ok = json!({"sendAs": [entry(ME, "<p>Hi</p>", true, "")]});
    // A token about to expire is not reused.
    t.http.token("short", 30);
    t.http.push(200, ok.clone());
    t.svc.import(ACC, false).await.unwrap();
    t.http.token("fresh", 3600);
    t.http.push(200, ok.clone());
    t.svc.import(ACC, false).await.unwrap();
    assert_eq!(t.http.token_requests(), 2);
    // A 401 drops the cached token and retries once with a new one.
    t.http.push(401, json!({"error": {"code": 401, "status": "UNAUTHENTICATED"}}));
    t.http.token("fresher", 3600);
    t.http.push(200, ok);
    t.svc.import(ACC, false).await.unwrap();
    assert_eq!(t.http.token_requests(), 3);
    assert_eq!(t.http.seen.lock().last().unwrap(), &Req::Get("fresher".into()));
}

#[tokio::test]
async fn gmail_api_not_enabled_gives_the_fix() {
    let t = env();
    t.http.token("ya29.a", 3600);
    t.http.push(
        403,
        json!({"error": {"code": 403, "status": "PERMISSION_DENIED",
            "message": "Gmail API has not been used in project 123 before or it is disabled.",
            "errors": [{"reason": "accessNotConfigured", "domain": "usageLimits"}],
            "details": [{"@type": "type.googleapis.com/google.rpc.ErrorInfo", "reason": "SERVICE_DISABLED"}]}}),
    );
    let e = t.svc.import(ACC, false).await.unwrap_err();
    assert_eq!(e.code, "gmail-api-disabled");
    assert_eq!(e.message, GMAIL_API_DISABLED);
    assert!(e.message.contains("APIs & Services → Library → Gmail API"));
    // Shown as status (persisted), and the account still counts as never imported.
    let s = t.svc.status(ACC);
    assert_eq!(s.state, "error");
    assert_eq!(s.error.unwrap().code, "gmail-api-disabled");
    assert_eq!(t.svc.never_imported(), vec![ACC.to_string()]);
    assert_eq!(t.events.0.lock().last().unwrap().state, "error");
    // The new-style error with only SERVICE_DISABLED maps the same way.
    let e = gmail_error(403, &json!({"error": {"code": 403, "details": [{"reason": "SERVICE_DISABLED"}]}}).to_string());
    assert_eq!(e.code, "gmail-api-disabled");
}

#[tokio::test]
async fn offline_and_refused_token_errors() {
    let t = env();
    t.http.push_offline();
    let e = t.svc.import(ACC, false).await.unwrap_err();
    assert_eq!(e.code, "offline");
    t.http.push(400, json!({"error": "invalid_grant", "error_description": "Token has been expired or revoked."}));
    let e = t.svc.import(ACC, false).await.unwrap_err();
    assert_eq!(e.code, "token-refused");
    assert!(e.message.contains("Settings → Accounts"));
    // Nothing secret in any message.
    for m in [&e.message, &t.svc.status(ACC).error.unwrap().message] {
        assert!(!m.contains(RT) && !m.contains(SECRET));
    }
    assert_eq!(gmail_error(403, r#"{"error":{"errors":[{"reason":"insufficientPermissions"}]}}"#).code, "scope-missing");
    assert_eq!(gmail_error(503, "").code, "busy");
}

#[test]
fn token_debug_hides_secrets() {
    let c = FakeAccounts::default().credentials(ACC).unwrap();
    let d = format!("{c:?}");
    assert!(!d.contains(RT) && !d.contains(SECRET), "{d}");
}

#[test]
fn removed_account_drops_its_import_state() {
    use crate::accounts::purge::AccountDataOwner;
    let t = env();
    t.db.setting_set(&state_key(ACC), &StoredState { last_imported_at: Some(1), ..Default::default() }).unwrap();
    t.settings.account_removed(ACC);
    assert_eq!(t.db.setting_get::<StoredState>(&state_key(ACC)).unwrap(), None);
}
