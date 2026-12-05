use std::sync::Arc;

use serde_json::{Value, json};

use super::{FILE_NAME, Settings, registry};
use crate::appdb::{AppDb, NewIdentity};

struct T {
    _dir: tempfile::TempDir,
    db: Arc<AppDb>,
    s: Arc<Settings>,
}

fn open_with(file: Option<&str>) -> T {
    let dir = tempfile::tempdir().unwrap();
    let db = Arc::new(AppDb::open(&dir.path().join("peregrine.db")).unwrap());
    for (acc, email) in [("acc-g", "me@gmail.test"), ("acc-m", "me@hooli.test")] {
        db.identity_add(NewIdentity {
            account_id: acc.into(),
            email: email.into(),
            name: "Me".into(),
            signature_html: String::new(),
            is_default: true,
        })
        .unwrap();
    }
    if let Some(f) = file {
        std::fs::write(dir.path().join(FILE_NAME), f).unwrap();
    }
    let s = Settings::start(db.clone(), dir.path());
    T { _dir: dir, db, s }
}

fn file_json(t: &T) -> Value {
    serde_json::from_str(&std::fs::read_to_string(t.s.path()).unwrap()).unwrap()
}

#[test]
fn defaults_and_file_written_at_start() {
    let t = open_with(None);
    let snap = t.s.snapshot().unwrap();
    assert_eq!(snap.values["undoSendSeconds"], json!(10));
    assert_eq!(snap.values["appearance.theme"], json!("system"));
    let f = file_json(&t);
    assert_eq!(f["version"], json!(super::FILE_VERSION));
    assert_eq!(f["settings"]["sendLateThresholdMinutes"], json!(60));
    assert_eq!(f["identities"].as_array().unwrap().len(), 2);
    assert!(f["$keys"]["undoSendSeconds"].is_string());
    // Pretty-printed, readable.
    assert!(std::fs::read_to_string(t.s.path()).unwrap().contains("\n  \"settings\": {"));
}

#[test]
fn set_validates_per_key_and_mirrors_to_file() {
    let t = open_with(None);
    assert_eq!(t.s.set("undoSendSeconds", &json!(20)).unwrap(), json!(20));
    assert_eq!(t.db.setting_get::<u32>("undoSendSeconds").unwrap(), Some(20));
    assert_eq!(file_json(&t)["settings"]["undoSendSeconds"], json!(20));
    assert_eq!(t.s.set("attachments.saveFolder", &json!(" ~/Mail ")).unwrap(), json!("~/Mail"));
    assert_eq!(t.s.set("attachments.saveFolder", &json!("/Volumes/Work")).unwrap(), json!("/Volumes/Work"));
    assert_eq!(t.s.set("attachments.saveFolder", &json!("")).unwrap(), json!(null));

    for (k, v) in [
        ("undoSendSeconds", json!(31)),
        ("undoSendSeconds", json!(-1)),
        ("undoSendSeconds", json!("10")),
        ("sendLateThresholdMinutes", json!(0)),
        ("appearance.theme", json!("sepia")),
        ("internalDomains", json!(["not a domain"])),
        ("reading.imageAllowSenders", json!(["shop.test"])),
        ("reading.remoteImages", json!("always")),
        ("keys.bindings", json!({"nav.down": "j"})),
        ("keys.bindings", json!({"bad id!": ["j"]})),
        ("no.such.key", json!(1)),
        ("attachments.saveFolder", json!("Documents/x")),
        ("ai.auto.summaries", json!("yes")),
        ("ai.auto.maxRequestsPerDay", json!(0)),
        ("ai.auto.maxTokensPerDay", json!(999)),
        ("ai.categories", json!([{"name": ""}])),
        ("ai.categories", json!([{"id": "none", "name": "Nothing"}])),
        ("ai.categories", json!([{"id": "Bad Id", "name": "X"}])),
        ("ai.categories", json!([{"id": "a", "name": "A"}, {"id": "a", "name": "B"}])),
        ("ai.categories", json!([{"name": "A", "description": "x".repeat(301)}])),
    ] {
        let e = t.s.set(k, &v).unwrap_err();
        assert_eq!(e.code(), "invalid", "{k} {v}");
    }
    assert_eq!(t.db.setting_get::<u32>("undoSendSeconds").unwrap(), Some(20));

    // Automatic AI is off by default (AI-5); categories get ids from their names.
    let snap = t.s.snapshot().unwrap();
    assert_eq!(snap.values["ai.auto.summaries"], json!(false));
    assert_eq!(snap.values["ai.auto.categorize"], json!(false));
    assert_eq!(snap.values["ai.categories"], json!([]));
    assert_eq!(
        t.s.set("ai.categories", &json!([{"name": " Receipts & invoices ", "description": " Orders "}, {"id": "jobs", "name": "Recruiting"}])).unwrap(),
        json!([{"id": "receipts-invoices", "name": "Receipts & invoices", "description": "Orders"}, {"id": "jobs", "name": "Recruiting", "description": ""}])
    );

    // Normalisation.
    assert_eq!(t.s.set("internalDomains", &json!(["@Hooli.Test", "hooli.test", "corp.hooli.test."])).unwrap(), json!(["hooli.test", "corp.hooli.test"]));
    assert_eq!(t.s.set("reading.imageAllowSenders", &json!(["News@Shop.Test", "news@shop.test"])).unwrap(), json!(["news@shop.test"]));
    assert_eq!(t.s.set("keys.bindings", &json!({"nav.down": ["Shift+J"]})).unwrap(), json!({"nav.down": ["shift+j"]}));
}

#[test]
fn null_deletes_and_default_identity_is_checked() {
    let t = open_with(None);
    assert_eq!(t.s.set("compose.defaultIdentityId", &json!("nope")).unwrap_err().code(), "not-found");
    let id = t.db.identity_list(Some("acc-m")).unwrap()[0].id.clone();
    t.s.identity_set_default(&id).unwrap();
    assert_eq!(t.db.setting_get::<String>("compose.defaultIdentityId").unwrap(), Some(id));
    t.s.set("compose.defaultIdentityId", &Value::Null).unwrap();
    assert_eq!(t.db.setting_get::<String>("compose.defaultIdentityId").unwrap(), None);
}

#[test]
fn other_writers_are_mirrored_through_the_hook() {
    let t = open_with(None);
    // e.g. ai_settings_set writes the appdb key directly.
    t.db.setting_set("ai.defaultModel", "anthropic/claude").unwrap();
    assert_eq!(file_json(&t)["settings"]["ai.defaultModel"], json!("anthropic/claude"));
    // Internal state never reaches the file.
    t.db.setting_set("workflow.returned", &json!([1, 2])).unwrap();
    assert!(!std::fs::read_to_string(t.s.path()).unwrap().contains("workflow.returned"));
}

#[test]
fn round_trip_through_the_file() {
    let a = open_with(None);
    a.s.set("undoSendSeconds", &json!(5)).unwrap();
    a.s.set("appearance.theme", &json!("dark")).unwrap();
    a.s.set("keys.bindings", &json!({"triage.archive": ["y"]})).unwrap();
    let m = a.db.identity_list(Some("acc-m")).unwrap()[0].clone();
    a.s.identity_save(Some(&m.id), "acc-m", "", "Me at Hooli", Some("<p>Me<script>x()</script></p>")).unwrap();
    a.s.identity_save(None, "acc-g", "Alias@Gmail.test", "Alias", None).unwrap();
    a.s.from_rule_set("hooli.test", &m.id).unwrap();
    let text = std::fs::read_to_string(a.s.path()).unwrap();
    assert!(!text.contains("script"));

    // A fresh install restores it from the file.
    let b = open_with(Some(&text));
    assert!(b.s.snapshot().unwrap().warnings.is_empty(), "{:?}", b.s.snapshot().unwrap().warnings);
    assert_eq!(b.db.setting_get::<u32>("undoSendSeconds").unwrap(), Some(5));
    assert_eq!(b.db.setting_get::<String>("appearance.theme").unwrap().as_deref(), Some("dark"));
    assert_eq!(b.db.setting_get::<Value>("keys.bindings").unwrap(), Some(json!({"triage.archive": ["y"]})));
    let bm = b.db.identity_list(Some("acc-m")).unwrap();
    assert_eq!(bm[0].name, "Me at Hooli");
    assert_eq!(bm[0].signature_html, "<p>Me</p>");
    assert!(b.db.identity_list(Some("acc-g")).unwrap().iter().any(|i| i.email == "alias@gmail.test"));
    let rules = b.s.from_rules().unwrap();
    assert_eq!(rules.len(), 1);
    assert_eq!(rules[0].domain, "hooli.test");
    assert_eq!(rules[0].identity_id, bm[0].id);
    // The library came along with its ids; the identity names its entry.
    let key = |l: Vec<crate::appdb::Signature>| l.into_iter().map(|s| (s.id, s.name, s.html, s.source)).collect::<Vec<_>>();
    assert_eq!(key(b.s.signatures().unwrap()), key(a.s.signatures().unwrap()));
    assert_eq!(bm[0].signature_id, a.db.identity_get(&m.id).unwrap().signature_id);
    // Re-rendering gives the same file (stable output).
    assert_eq!(b.s.render_file().unwrap(), text);
}

#[test]
fn import_ignores_invalid_values_with_warnings() {
    let file = json!({
        "version": 1,
        "settings": {
            "undoSendSeconds": 99,
            "sendLateThresholdMinutes": 15,
            "appearance.theme": "neon",
            "made.up": true,
            "internalDomains": ["Hooli.test"]
        },
        "identities": [{"accountId": "acc-x", "email": "x@x.test", "name": "X"}],
        "fromRules": [
            {"domain": "hooli.test", "identity": "me@hooli.test"},
            {"domain": "bad domain", "identity": "me@hooli.test"},
            {"domain": "other.test", "identity": "ghost@nowhere.test"}
        ]
    });
    let t = open_with(Some(&file.to_string()));
    let w = t.s.snapshot().unwrap().warnings;
    assert_eq!(w.len(), 6, "{w:#?}");
    assert!(w.iter().any(|x| x.starts_with("undoSendSeconds must be between 0 and 30")));
    assert!(w.iter().any(|x| x.contains("made.up")));
    assert!(w.iter().any(|x| x.contains("acc-x")));
    // Valid entries applied, invalid ones left at their current value.
    assert_eq!(t.db.setting_get::<u32>("undoSendSeconds").unwrap(), None);
    assert_eq!(t.db.setting_get::<i64>("sendLateThresholdMinutes").unwrap(), Some(15));
    assert_eq!(t.db.setting_get::<Vec<String>>("internalDomains").unwrap(), Some(vec!["hooli.test".into()]));
    assert_eq!(t.s.from_rules().unwrap().iter().map(|r| r.domain.as_str()).collect::<Vec<_>>(), vec!["hooli.test"]);
    // The file is rewritten with what was applied.
    let f = file_json(&t);
    assert_eq!(f["settings"]["undoSendSeconds"], json!(10));
    assert!(f["settings"].get("made.up").is_none());
}

#[test]
fn broken_file_imports_nothing_and_is_rewritten() {
    let t = open_with(Some("{ not json"));
    let w = t.s.snapshot().unwrap().warnings;
    assert_eq!(w.len(), 1);
    assert!(w[0].contains("not valid JSON"));
    assert_eq!(file_json(&t)["version"], json!(super::FILE_VERSION));
}

#[test]
fn alias_rules() {
    let t = open_with(None);
    assert_eq!(t.s.identity_save(None, "acc-g", "not-an-address", "x", None).unwrap_err().code(), "invalid");
    assert_eq!(t.s.identity_save(None, "acc-g", "ME@gmail.test", "x", None).unwrap_err().code(), "invalid");
    assert_eq!(t.s.identity_save(None, "acc-none", "a@b.test", "x", None).unwrap_err().code(), "not-found");
    let alias = t.s.identity_save(None, "acc-g", "a@b.test", "A", None).unwrap();
    let own = t.db.identity_list(Some("acc-g")).unwrap().into_iter().find(|i| i.email == "me@gmail.test").unwrap();
    assert_eq!(t.s.identity_delete(&own.id, &["me@gmail.test".into()]).unwrap_err().code(), "invalid");
    t.s.identity_set_default(&alias.id).unwrap();
    t.s.identity_delete(&alias.id, &["me@gmail.test".into()]).unwrap();
    assert_eq!(t.db.setting_get::<String>("compose.defaultIdentityId").unwrap(), None);
}

#[test]
fn style_profiles_validate() {
    let t = open_with(None);
    assert_eq!(t.s.set("ai.styleProfiles", &json!({"a": "  Warm.  ", "b": " "})).unwrap(), json!({"a": "Warm."}));
    assert!(t.s.set("ai.styleProfiles", &json!({"a": "x".repeat(2001)})).is_err());
    assert!(t.s.set("ai.styleProfiles", &json!({"a": 3})).is_err());
    assert!(t.s.set("ai.styleProfiles", &json!(["a"])).is_err());
}

#[test]
fn use_writing_style_is_a_bool_on_by_default() {
    let t = open_with(None);
    assert_eq!(t.s.snapshot().unwrap().values["ai.useWritingStyle"], json!(true));
    assert_eq!(t.s.set("ai.useWritingStyle", &json!(false)).unwrap(), json!(false));
    assert!(t.s.set("ai.useWritingStyle", &json!("no")).is_err());
}

#[test]
fn every_default_validates() {
    for k in registry::KEYS {
        assert_eq!((k.validate)(&(k.default)()).unwrap(), (k.default)(), "{}", k.key);
    }
}

#[test]
fn launch_at_login_applies_then_stores() {
    use crate::autostart::{LoginItem, program_args};
    let t = open_with(None);
    assert!(!t.s.launch_at_login());
    assert_eq!(t.s.snapshot().unwrap().values["app.launchAtLogin"], json!(false));
    let agents = tempfile::tempdir().unwrap();
    let item = |dir: std::path::PathBuf| LoginItem {
        dir,
        label: "com.peregrine.app".into(),
        args: program_args(std::path::Path::new("/Applications/Peregrine.app/Contents/MacOS/peregrine")),
    };
    let li = item(agents.path().to_path_buf());

    assert!(t.s.set_launch_at_login_with(&json!("yes"), &li).is_err());
    assert!(!li.path().exists());

    assert_eq!(t.s.set_launch_at_login_with(&json!(true), &li).unwrap(), json!(true));
    assert!(li.path().exists());
    assert!(t.s.launch_at_login());
    assert_eq!(file_json(&t)["settings"]["app.launchAtLogin"], json!(true));

    // The system change fails (LaunchAgents is a file): the stored value stays as it was.
    let blocker = agents.path().join("blocked");
    std::fs::write(&blocker, "").unwrap();
    let bad = item(blocker.clone());
    let err = t.s.set_launch_at_login_with(&json!(true), &bad).unwrap_err();
    assert_eq!(err.code(), "io");
    assert!(err.to_string().starts_with("Could not change the login item"), "{err}");
    assert!(t.s.launch_at_login());

    assert_eq!(t.s.set_launch_at_login_with(&json!(false), &li).unwrap(), json!(false));
    assert!(!li.path().exists());
    assert!(!t.s.launch_at_login());
}

/// ACC-7: `sync.bodyWindowDays` is "all" by default, accepts 1–73000 days and reaches the
/// engine environment through `body_window_env`.
#[test]
fn body_window_setting_validates_and_maps_to_the_engine_env() {
    let t = open_with(None);
    let key = registry::SYNC_BODY_WINDOW_KEY;
    assert_eq!(t.s.snapshot().unwrap().values[key], json!("all"));
    assert_eq!(t.s.body_window_env(), "all");
    for bad in [json!(0), json!(73_001), json!("foo"), json!(1.5), json!(true), json!("30")] {
        let e = t.s.set(key, &bad).unwrap_err();
        assert!(e.to_string().contains("whole number of days"), "{bad}: {e}");
    }
    assert_eq!(t.s.set(key, &json!(30)).unwrap(), json!(30));
    assert_eq!(t.s.body_window_env(), "30");
    assert_eq!(t.s.set(key, &json!(73_000)).unwrap(), json!(73_000));
    assert_eq!(t.s.set(key, &json!("all")).unwrap(), json!("all"));
    assert_eq!(t.s.body_window_env(), "all");
    // The file documents it.
    assert!(file_json(&t)["$keys"][key].as_str().unwrap().contains("ACC-7"));
}

/// ACC-6: settings that name a removed account are dropped.
#[test]
fn removed_account_entries_are_dropped() {
    use crate::accounts::purge::AccountDataOwner;
    let t = open_with(None);
    let g = t.db.identity_list(Some("acc-g")).unwrap().remove(0);
    t.s.set("compose.defaultIdentityId", &json!(g.id)).unwrap();
    t.s.set("ai.accountEnabled", &json!({"acc-g": false, "acc-m": false})).unwrap();
    t.s.set("ai.styleProfiles", &json!({"acc-g": "- You write briefly.", "acc-m": "- Formal."})).unwrap();
    t.db.delete_account("acc-g").unwrap();
    t.s.account_removed("acc-g");
    let v = t.s.snapshot().unwrap().values;
    assert_eq!(v["compose.defaultIdentityId"], Value::Null);
    assert_eq!(v["ai.accountEnabled"], json!({"acc-m": false}));
    assert_eq!(v["ai.styleProfiles"], json!({"acc-m": "- Formal."}));
    let f = file_json(&t);
    assert!(f["identities"].as_array().unwrap().iter().all(|i| i["accountId"] != "acc-g"));
}

#[test]
fn signature_sanitiser_keeps_pasted_images_only_as_image_sources() {
    let png = "data:image/png;base64,iVBORw0KGgo=";
    let out = super::clean_signature(&format!(
        r#"<img src="{png}"><img src="data:image/svg+xml;base64,PHN2Zz4="><a href="data:text/html;base64,PHNjcmlwdD4=">x</a><img src="https://example.com/l.png">"#
    ));
    assert!(out.contains(&format!(r#"src="{png}""#)), "{out}");
    assert!(!out.contains("svg+xml"), "{out}");
    assert!(!out.contains("data:text"), "{out}");
    assert!(out.contains(r#"src="https://example.com/l.png""#), "{out}");

    // Parser-normalisation bypasses: leading controls and tab/newline inside the scheme
    // still read as data: to a URL parser, so they are judged as data: too.
    let tricks = super::clean_signature(concat!(
        r#"<a href="&#1;data:text/html,<script>alert(1)</script>">a</a>"#,
        r#"<a href="da&#9;ta:text/html;base64,PHNjcmlwdD4=">b</a>"#,
        r#"<a href="d&#10;ata:text/html;base64,PHNjcmlwdD4=">c</a>"#,
        r#"<img src="da&#9;ta:image/svg+xml,<svg/>">"#,
        r#"<img src="&#1;data:image/svg+xml;base64,PHN2Zz4=">"#,
        r#"<img src="data:image/png;base64,iVBOR&quot;onerror=x">"#,
    ));
    assert!(!tricks.contains("href"), "{tricks}");
    assert!(!tricks.contains("svg") && !tricks.contains("text/html") && !tricks.contains("src="), "{tricks}");

    // An accepted image comes out in the canonical form the draft's cid: conversion matches.
    for raw in [" data:image/png;base64,iVBORw0KGgo=", "DATA:IMAGE/PNG;BASE64,iVBORw0KGgo=", "da&#9;ta:image/png;base64,iVBOR\nw0KGgo="] {
        let out = super::clean_signature(&format!(r#"<img src="{raw}">"#));
        assert_eq!(out, format!(r#"<img src="{png}">"#), "{raw}");
    }
}

#[test]
fn remote_images_default_is_trusted_and_the_old_default_does_not_pin() {
    // New install: no row, reads as "trusted".
    let t = open_with(None);
    assert_eq!(t.s.snapshot().unwrap().values["reading.remoteImages"], json!("trusted"));
    assert_eq!(t.s.snapshot().unwrap().values["reading.trustFrequentMin"], json!(2));
    assert!(t.s.set("reading.remoteImages", &json!("trusted")).is_ok());
    assert!(t.s.set("reading.trustFrequentMin", &json!(11)).is_err());
    assert!(t.s.set("reading.imageBlockSenders", &json!(["not-an-address"])).is_err());

    // Upgrade: the mirror written by the old build says "block" (its default, never chosen):
    // importing it must not store it, so the user moves to the new default.
    let old = r#"{"version":1,"settings":{"reading.remoteImages":"block","undoSendSeconds":10}}"#;
    let t = open_with(Some(old));
    assert_eq!(t.db.setting_get::<String>("reading.remoteImages").unwrap(), None);
    assert_eq!(t.s.snapshot().unwrap().values["reading.remoteImages"], json!("trusted"));
    assert_eq!(file_json(&t)["settings"]["reading.remoteImages"], json!("trusted"));

    // Someone who chose "block" in the app has a row: kept, and re-importing changes nothing.
    t.s.set("reading.remoteImages", &json!("block")).unwrap();
    assert!(t.s.import_value(&serde_json::from_str(old).unwrap()).is_empty());
    assert_eq!(t.db.setting_get::<String>("reading.remoteImages").unwrap().as_deref(), Some("block"));
    // An explicit "allow" in the file is a real choice.
    let t = open_with(Some(r#"{"version":1,"settings":{"reading.remoteImages":"allow"}}"#));
    assert_eq!(t.db.setting_get::<String>("reading.remoteImages").unwrap().as_deref(), Some("allow"));
    assert_eq!(registry::former_default("reading.remoteImages"), Some((2, json!("block"))));
    assert_eq!(registry::former_default("undoSendSeconds"), None);
}

#[test]
fn remote_images_migration_is_one_shot() {
    // Launch after the upgrade: the version-1 mirror's "block" is skipped and the file is
    // rewritten at the current version, saying "trusted".
    let t = open_with(Some(r#"{"version":1,"settings":{"reading.remoteImages":"block"}}"#));
    assert_eq!(t.db.setting_get::<String>("reading.remoteImages").unwrap(), None);
    assert_eq!(file_json(&t)["version"], json!(super::FILE_VERSION));
    assert_eq!(file_json(&t)["settings"]["reading.remoteImages"], json!("trusted"));
    // The owner then edits the (current-version) file to "block": a real choice, imported.
    let edited = json!({"version": super::FILE_VERSION, "settings": {"reading.remoteImages": "block"}});
    assert!(t.s.import_value(&edited).is_empty());
    assert_eq!(t.db.setting_get::<String>("reading.remoteImages").unwrap().as_deref(), Some("block"));
    // A hand-written file without a version is a choice too.
    let t = open_with(Some(r#"{"settings":{"reading.remoteImages":"block"}}"#));
    assert_eq!(t.db.setting_get::<String>("reading.remoteImages").unwrap().as_deref(), Some("block"));
}

#[test]
fn per_job_models_validate() {
    let t = open_with(None);
    for key in ["ai.models", "ai.anthropic.models"] {
        assert_eq!(
            t.s.set(key, &json!({"summarize": "  cheap/model ", "draft": "", "edit": null})).unwrap(),
            json!({"summarize": "cheap/model"}),
            "{key}"
        );
        assert!(t.s.set(key, &json!({"nope": "x"})).unwrap_err().to_string().contains("unknown job"));
        assert!(t.s.set(key, &json!({"ask": 3})).is_err());
        assert!(t.s.set(key, &json!({"ask": "x".repeat(201)})).is_err());
        assert!(t.s.set(key, &json!(["x"])).is_err());
    }
}

#[test]
fn signature_library_crud_and_identity_pickers() {
    let t = open_with(None);
    let w = t.s.signature_save(None, Some("  Work  "), Some("<p>Work<script>x()</script></p>")).unwrap();
    assert_eq!((w.name.as_str(), w.html.as_str(), w.source.as_str()), ("Work", "<p>Work</p>", "manual"));
    let blank = t.s.signature_save(None, Some(""), None).unwrap();
    assert_eq!((blank.name.as_str(), blank.html.as_str()), ("Untitled signature", ""));
    // Rename keeps the HTML; edit keeps the name.
    let w = t.s.signature_save(Some(&w.id), Some("Work long"), None).unwrap();
    assert_eq!((w.name.as_str(), w.html.as_str()), ("Work long", "<p>Work</p>"));
    let w = t.s.signature_save(Some(&w.id), None, Some("<p>Work 2</p>")).unwrap();
    assert_eq!((w.name.as_str(), w.html.as_str()), ("Work long", "<p>Work 2</p>"));
    assert_eq!(t.s.signature_save(Some("ghost"), Some("x"), None).unwrap_err().code(), "not-found");
    assert_eq!(t.s.signature_save(None, Some("x"), Some(&"a".repeat(100_001))).unwrap_err().code(), "invalid");
    let copy = t.s.signature_duplicate(&w.id).unwrap();
    assert_eq!((copy.name.as_str(), copy.html.as_str()), ("Work long copy", "<p>Work 2</p>"));
    assert_ne!(copy.id, w.id);

    let m = t.db.identity_list(Some("acc-m")).unwrap()[0].clone();
    let m2 = t.s.identity_set_signatures(&m.id, Some(&w.id), &copy.id, false).unwrap();
    assert_eq!((m2.signature_html.as_str(), m2.reply_signature_html.as_str()), ("<p>Work 2</p>", "<p>Work 2</p>"));
    assert_eq!(m2.reply_signature_id.as_deref(), Some(copy.id.as_str()));
    assert_eq!(t.s.identity_set_signatures(&m.id, Some("ghost"), "same", false).unwrap_err().code(), "not-found");
    // The file names them by id and survives a round trip.
    let f = file_json(&t);
    assert_eq!(f["version"], json!(3));
    let fi = f["identities"].as_array().unwrap().iter().find(|i| i["email"] == "me@hooli.test").unwrap().clone();
    assert_eq!((fi["signature"].clone(), fi["replySignature"].clone()), (json!(w.id), json!(copy.id)));
    assert!(fi.get("signatureHtml").is_none());
    assert_eq!(f["signatures"].as_array().unwrap().len(), 3);
    let b = open_with(Some(&std::fs::read_to_string(t.s.path()).unwrap()));
    assert!(b.s.snapshot().unwrap().warnings.is_empty(), "{:?}", b.s.snapshot().unwrap().warnings);
    let bm = b.db.identity_list(Some("acc-m")).unwrap()[0].clone();
    assert_eq!((bm.signature_html.as_str(), bm.reply_signature_id.as_deref()), ("<p>Work 2</p>", Some(copy.id.as_str())));

    // Delete in use: falls back to none, users returned.
    assert_eq!(t.s.signature_delete(&copy.id).unwrap(), vec![m.id.clone()]);
    let m3 = t.db.identity_get(&m.id).unwrap();
    assert_eq!((m3.signature_html.as_str(), m3.reply_signature_html.as_str()), ("<p>Work 2</p>", ""));
    assert_eq!(t.s.signature_delete(&copy.id).unwrap_err().code(), "not-found");
    assert_eq!(file_json(&t)["identities"].as_array().unwrap().iter().find(|i| i["email"] == "me@hooli.test").unwrap()["replySignature"], json!("none"));
    // Never chosen (null) and none by choice ("none") survive a round trip apart.
    let g = t.db.identity_list(Some("acc-g")).unwrap()[0].clone();
    let fg = |f: &Value| f["identities"].as_array().unwrap().iter().find(|i| i["email"] == "me@gmail.test").unwrap()["signature"].clone();
    assert_eq!(fg(&file_json(&t)), Value::Null);
    // Changing only the reply choice keeps "never chosen" (a Gmail import may still assign
    // one), here and through settings.json.
    let g2 = t.s.identity_set_signatures(&g.id, None, &w.id, true).unwrap();
    assert!(!g2.signature_chosen, "new emails still never chosen");
    assert_eq!((g2.signature_html.as_str(), g2.reply_signature_html.as_str()), ("", "<p>Work 2</p>"));
    assert_eq!(fg(&file_json(&t)), Value::Null);
    let d = open_with(Some(&std::fs::read_to_string(t.s.path()).unwrap()));
    let dg = d.db.identity_list(Some("acc-g")).unwrap()[0].clone();
    assert!(!dg.signature_chosen);
    assert_eq!(dg.reply_signature_html, "<p>Work 2</p>");
    t.s.identity_set_signatures(&g.id, None, "same", false).unwrap();
    assert_eq!(fg(&file_json(&t)), json!("none"));
    let c = open_with(Some(&std::fs::read_to_string(t.s.path()).unwrap()));
    let cg = c.db.identity_list(Some("acc-g")).unwrap()[0].clone();
    assert!(cg.signature_chosen && cg.signature_id.is_none());
    let cm = c.db.identity_list(Some("acc-m")).unwrap()[0].clone();
    assert!(cm.signature_chosen);
}

#[test]
fn version_2_file_signatures_move_into_the_library() {
    let file = json!({
        "version": 2,
        "identities": [
            {"accountId": "acc-m", "email": "me@hooli.test", "name": "Me", "signatureHtml": "<p>Shared</p>"},
            {"accountId": "acc-g", "email": "me@gmail.test", "name": "Me", "signatureHtml": "<p>Shared</p>"}
        ]
    });
    let t = open_with(Some(&file.to_string()));
    assert!(t.s.snapshot().unwrap().warnings.is_empty(), "{:?}", t.s.snapshot().unwrap().warnings);
    let lib = t.s.signatures().unwrap();
    assert_eq!(lib.len(), 1, "identical HTML is one entry");
    assert_eq!(lib[0].used_by.len(), 2);
    for acc in ["acc-m", "acc-g"] {
        let i = t.db.identity_list(Some(acc)).unwrap().remove(0);
        assert_eq!((i.signature_html.as_str(), i.reply_signature_html.as_str()), ("<p>Shared</p>", "<p>Shared</p>"));
    }
}

#[test]
fn reading_pane_keys_default_and_validate() {
    let t = open_with(None);
    let v = t.s.snapshot().unwrap().values;
    assert_eq!(v["layout.readingPane"], json!("off"));
    assert_eq!(v["layout.paneListWidth"], json!(380));
    assert_eq!(v["reading.paneMarkReadAfter"], json!(2));
    assert_eq!(t.s.set("layout.readingPane", &json!("right")).unwrap(), json!("right"));
    assert!(t.s.set("layout.readingPane", &json!("below")).is_err());
    assert_eq!(t.s.set("layout.paneListWidth", &json!(420)).unwrap(), json!(420));
    assert!(t.s.set("layout.paneListWidth", &json!(299)).is_err());
    assert!(t.s.set("layout.paneListWidth", &json!(1201)).is_err());
    for ok in [json!(0), json!(1), json!(2), json!(5), Value::Null] {
        assert_eq!(t.s.set("reading.paneMarkReadAfter", &ok).unwrap(), ok);
    }
    for bad in [json!(3), json!(-1), json!(1.5), json!("2")] {
        assert!(t.s.set("reading.paneMarkReadAfter", &bad).is_err(), "{bad}");
    }
}
