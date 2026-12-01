use super::*;

const G: &str = "acct-google";
const M: &str = "acct-m365";
const G_ADDR: &str = "owner@workspace.example";
const M_ADDR: &str = "owner@msinp.com";

fn ident(account: &str, email: &str, sig: Option<&str>, default: bool) -> Identity {
    Identity {
        account_id: account.into(),
        email: email.into(),
        name: "Owner".into(),
        signature_html: sig.map(str::to_string),
        is_default: default,
    }
}

/// The owner's real setup: Google Workspace (default) + Microsoft 365.
fn owner() -> Vec<Identity> {
    vec![
        ident(G, G_ADDR, Some("<p>Owner — Workspace</p>"), true),
        ident(M, M_ADDR, Some("<p>Owner — MSI</p>"), false),
    ]
}

fn owner_rules() -> DomainRules {
    DomainRules::new(vec![DomainRule {
        domains: vec!["msinp.com".into(), "msi.com.np".into()],
        identity_email: M_ADDR.into(),
    }])
}

fn p(e: &str) -> Participant {
    Participant::new("", e)
}

fn msg(id: &str, account: &str, date: i64, from: &str, to: &[&str]) -> ThreadMessage {
    ThreadMessage {
        id: id.into(),
        account_id: account.into(),
        date,
        from: vec![p(from)],
        to: to.iter().map(|e| p(e)).collect(),
        ..Default::default()
    }
}

fn opts() -> AddressOptions {
    AddressOptions::default()
}

fn reply(msgs: &[ThreadMessage], ids: &[Identity]) -> Choice {
    pick_reply_from(msgs, ids, None, opts()).unwrap()
}

fn new_from(to: &[&str]) -> Choice {
    let r: Vec<Participant> = to.iter().map(|e| p(e)).collect();
    pick_new_from(&r, &owner_rules(), &owner(), opts()).unwrap()
}

// ---- address -------------------------------------------------------------

#[test]
fn identity_address_case_and_wrappers() {
    let o = opts();
    assert_eq!(
        normalize_address("  Owner@MSINP.com ", o),
        "owner@msinp.com"
    );
    assert_eq!(
        normalize_address("Owner <Owner@Msinp.Com>", o),
        "owner@msinp.com"
    );
    assert_eq!(
        normalize_address("mailto:Owner@msinp.com", o),
        "owner@msinp.com"
    );
    assert!(same_address("OWNER@msinp.com", "owner@MSINP.COM", o));
    assert!(!same_address("", "", o));
    assert_eq!(split_address("no-at-sign"), None);
    assert_eq!(split_address("@d.com"), None);
}

#[test]
fn identity_address_plus_tags_off_by_default() {
    assert!(!same_address(
        "owner+x@msinp.com",
        "owner@msinp.com",
        opts()
    ));
    let fold = AddressOptions {
        fold_plus_tags: true,
        ..opts()
    };
    assert!(same_address("owner+x@msinp.com", "owner@msinp.com", fold));
    // A leading '+' is not a tag.
    assert_eq!(normalize_address("+x@d.com", fold), "+x@d.com");
}

#[test]
fn identity_address_gmail_dots_only_for_consumer_gmail() {
    let o = opts();
    assert!(same_address(
        "first.last@gmail.com",
        "firstlast@googlemail.com",
        o
    ));
    // Google Workspace custom domain: dots are significant.
    assert!(!same_address(
        "first.last@workspace.example",
        "firstlast@workspace.example",
        o
    ));
    let no_fold = AddressOptions {
        fold_consumer_gmail_dots: false,
        ..o
    };
    assert!(!same_address(
        "first.last@gmail.com",
        "firstlast@gmail.com",
        no_fold
    ));
}

// ---- CMP-3 replies --------------------------------------------------------

#[test]
fn identity_reply_to_google_address_uses_google() {
    let t = [msg("1", G, 10, "client@acme.com", &[G_ADDR])];
    let c = reply(&t, &owner());
    assert_eq!(c.identity.email, G_ADDR);
    assert!(matches!(
        c.reason,
        Reason::AddressedTo {
            field: RecipientField::To,
            ..
        }
    ));
}

#[test]
fn identity_reply_to_m365_address_uses_m365() {
    let t = [msg("1", M, 10, "boss@msi.com.np", &[M_ADDR])];
    assert_eq!(reply(&t, &owner()).identity.email, M_ADDR);
}

#[test]
fn identity_reply_thread_used_both_latest_inbound_wins() {
    let t = [
        msg("1", G, 10, "client@acme.com", &[G_ADDR]),
        msg("2", M, 20, "client@acme.com", &[M_ADDR]),
    ];
    let c = reply(&t, &owner());
    assert_eq!(c.identity.email, M_ADDR);
    assert!(matches!(c.reason, Reason::AddressedTo { ref message_id, .. } if message_id == "2"));
    // Order of the slice does not matter, dates do.
    let rev = [t[1].clone(), t[0].clone()];
    assert_eq!(reply(&rev, &owner()).identity.email, M_ADDR);
}

#[test]
fn identity_reply_own_sends_do_not_count_as_addressed_to_user() {
    // Inbound to Google; then the owner sent a follow-up from M365 cc'ing Google.
    let mut own = msg("2", M, 20, M_ADDR, &["client@acme.com"]);
    own.cc = vec![p(G_ADDR)];
    let t = [msg("1", G, 10, "client@acme.com", &[G_ADDR]), own];
    let c = reply(&t, &owner());
    assert_eq!(c.identity.email, G_ADDR);
    assert!(matches!(c.reason, Reason::AddressedTo { ref message_id, .. } if message_id == "1"));
}

#[test]
fn identity_reply_case_difference_matches() {
    let t = [msg("1", M, 10, "x@acme.com", &["OWNER@MsInP.CoM"])];
    assert_eq!(reply(&t, &owner()).identity.email, M_ADDR);
}

#[test]
fn identity_reply_cc_bcc_and_delivered_to() {
    let mut cc = msg("1", M, 10, "x@acme.com", &["someone@acme.com"]);
    cc.cc = vec![p(M_ADDR)];
    let c = reply(&[cc], &owner());
    assert!(matches!(
        c.reason,
        Reason::AddressedTo {
            field: RecipientField::Cc,
            ..
        }
    ));
    assert_eq!(c.identity.email, M_ADDR);

    let mut bcc = msg("1", M, 10, "x@acme.com", &["list@acme.com"]);
    bcc.bcc = vec![p(M_ADDR)];
    assert_eq!(reply(&[bcc], &owner()).identity.email, M_ADDR);

    let mut dt = msg("1", G, 10, "x@acme.com", &["list@acme.com"]);
    dt.delivered_to = vec![G_ADDR.into()];
    let c = reply(&[dt], &owner());
    assert_eq!(c.identity.email, G_ADDR);
    assert!(matches!(
        c.reason,
        Reason::AddressedTo {
            field: RecipientField::DeliveredTo,
            ..
        }
    ));
}

#[test]
fn identity_reply_message_to_both_prefers_holding_account() {
    // Same message delivered to both mailboxes; each copy replies from its own.
    let in_m = msg("1", M, 10, "x@acme.com", &[G_ADDR, M_ADDR]);
    assert_eq!(reply(&[in_m], &owner()).identity.email, M_ADDR);
    let in_g = msg("1", G, 10, "x@acme.com", &[M_ADDR, G_ADDR]);
    assert_eq!(reply(&[in_g], &owner()).identity.email, G_ADDR);
    // Neither account holds it (unknown account): To order decides.
    let other = msg("1", "acct-x", 10, "x@acme.com", &[M_ADDR, G_ADDR]);
    assert_eq!(reply(&[other], &owner()).identity.email, M_ADDR);
}

#[test]
fn identity_reply_alias() {
    let mut ids = owner();
    ids.push(ident(G, "sales@workspace.example", None, false));
    let t = [msg("1", G, 10, "x@acme.com", &["Sales@Workspace.example"])];
    assert_eq!(reply(&t, &ids).identity.email, "sales@workspace.example");
}

#[test]
fn identity_reply_plus_tag_only_when_enabled() {
    let t = [msg("1", M, 10, "x@acme.com", &["owner+news@msinp.com"])];
    // Off: no address match, fall back to the account holding the thread.
    let c = reply(&t, &owner());
    assert_eq!(c.identity.email, M_ADDR);
    assert_eq!(
        c.reason,
        Reason::ThreadAccount {
            account_id: M.into()
        }
    );
    // Held in Google but tagged M365 address: off → Google account; on → M365.
    let t = [msg("1", G, 10, "x@acme.com", &["owner+news@msinp.com"])];
    assert_eq!(reply(&t, &owner()).identity.email, G_ADDR);
    let fold = AddressOptions {
        fold_plus_tags: true,
        ..opts()
    };
    let c = pick_reply_from(&t, &owner(), None, fold).unwrap();
    assert_eq!(c.identity.email, M_ADDR);
    assert!(matches!(
        c.reason,
        Reason::AddressedTo {
            via_plus_tag: true,
            ..
        }
    ));
}

#[test]
fn identity_reply_exact_beats_plus_match_in_same_message() {
    let fold = AddressOptions {
        fold_plus_tags: true,
        ..opts()
    };
    let t = [msg(
        "1",
        "acct-x",
        10,
        "x@acme.com",
        &["owner+a@msinp.com", G_ADDR],
    )];
    let c = pick_reply_from(&t, &owner(), None, fold).unwrap();
    assert_eq!(c.identity.email, G_ADDR);
}

#[test]
fn identity_reply_no_match_fallbacks() {
    // Mailing-list mail: not addressed to any identity.
    let t = [msg(
        "1",
        M,
        10,
        "list@lists.example",
        &["list@lists.example"],
    )];
    let c = reply(&t, &owner());
    assert_eq!(
        (c.identity.email.as_str(), c.reason),
        (
            M_ADDR,
            Reason::ThreadAccount {
                account_id: M.into()
            }
        )
    );
    // Explicit thread account wins over the message's.
    let c = pick_reply_from(&t, &owner(), Some(G), opts()).unwrap();
    assert_eq!(c.identity.email, G_ADDR);
    // Unknown account → global default.
    let t = [msg(
        "1",
        "acct-x",
        10,
        "list@lists.example",
        &["list@lists.example"],
    )];
    assert_eq!(reply(&t, &owner()).reason, Reason::DefaultIdentity);
    // No default flagged → first identity.
    let mut ids = owner();
    ids[0].is_default = false;
    let c = reply(&t, &ids);
    assert_eq!(
        (c.identity.email.as_str(), c.reason),
        (G_ADDR, Reason::FirstIdentity)
    );
    // Empty thread → default.
    assert_eq!(reply(&[], &owner()).identity.email, G_ADDR);
    // No identities → None.
    assert!(pick_reply_from(&t, &[], None, opts()).is_none());
}

#[test]
fn identity_reply_account_with_alias_prefers_its_default() {
    let mut ids = owner();
    ids.insert(1, ident(M, "info@msinp.com", None, false));
    let t = [msg("1", M, 10, "list@l.example", &["list@l.example"])];
    assert_eq!(reply(&t, &ids).identity.email, "info@msinp.com"); // first of account
    ids[0].is_default = false;
    ids[2].is_default = true; // M365 primary is the global default
    assert_eq!(reply(&t, &ids).identity.email, M_ADDR);
}

#[test]
fn identity_reply_only_own_sends_uses_sent_from() {
    let t = [
        msg("1", G, 10, G_ADDR, &["x@acme.com"]),
        msg("2", M, 20, M_ADDR, &["x@acme.com"]),
    ];
    let c = reply(&t, &owner());
    assert_eq!(c.identity.email, M_ADDR);
    assert_eq!(
        c.reason,
        Reason::SentFrom {
            message_id: "2".into()
        }
    );
}

#[test]
fn identity_reply_ignores_drafts_and_ties_use_input_order() {
    let mut draft = msg("d", M, 99, "x@acme.com", &[M_ADDR]);
    draft.draft = true;
    let t = [msg("1", G, 10, "x@acme.com", &[G_ADDR]), draft];
    assert_eq!(reply(&t, &owner()).identity.email, G_ADDR);
    let t = [
        msg("1", G, 10, "x@acme.com", &[G_ADDR]),
        msg("2", M, 10, "y@acme.com", &[M_ADDR]),
    ];
    assert_eq!(reply(&t, &owner()).identity.email, M_ADDR);
}

#[test]
fn identity_reply_deserialises_engine_message_json() {
    let json = r#"[{"__cls":"Message","id":"m1","aid":"acct-m365","date":1700000000,
        "from":[{"name":"Boss","email":"boss@msi.com.np"}],
        "to":[{"name":"Owner","email":"Owner@msinp.com"}],"cc":[],"bcc":[],"replyTo":[],
        "draft":false,"subject":"Hi"}]"#;
    let t: Vec<ThreadMessage> = serde_json::from_str(json).unwrap();
    assert_eq!(t[0].account_id, M);
    assert_eq!(reply(&t, &owner()).identity.email, M_ADDR);
}

// ---- CMP-4 new mail -------------------------------------------------------

#[test]
fn identity_new_all_internal_uses_m365() {
    let c = new_from(&["a@msinp.com", "b@msi.com.np"]);
    assert_eq!(c.identity.email, M_ADDR);
    assert!(matches!(c.reason, Reason::DomainRule { rule_index: 0, .. }));
    assert_eq!(new_from(&["A@MSINP.COM"]).identity.email, M_ADDR);
    assert_eq!(new_from(&["it@hr.msi.com.np"]).identity.email, M_ADDR);
}

#[test]
fn identity_new_external_uses_google() {
    let c = new_from(&["client@acme.com"]);
    assert_eq!(c.identity.email, G_ADDR);
    assert_eq!(
        c.reason,
        Reason::ExternalRecipients {
            external: vec!["client@acme.com".into()]
        }
    );
    // Lookalike domains are external.
    assert_eq!(new_from(&["x@notmsinp.com"]).identity.email, G_ADDR);
    assert_eq!(
        new_from(&["x@msinp.com.evil.example"]).identity.email,
        G_ADDR
    );
}

#[test]
fn identity_new_mixed_uses_default() {
    let c = new_from(&["a@msinp.com", "client@acme.com"]);
    assert_eq!(c.identity.email, G_ADDR);
    assert_eq!(
        c.reason,
        Reason::ExternalRecipients {
            external: vec!["client@acme.com".into()]
        }
    );
}

#[test]
fn identity_new_no_recipients_and_invalid() {
    assert_eq!(new_from(&[]).reason, Reason::NoRecipients);
    assert_eq!(
        new_from(&["", "not-an-address"]).reason,
        Reason::NoRecipients
    );
    // Invalid entries are ignored, not treated as external.
    assert_eq!(
        new_from(&["not-an-address", "a@msinp.com"]).identity.email,
        M_ADDR
    );
}

#[test]
fn identity_new_rule_identity_missing_or_conflicting() {
    let only_google = vec![ident(G, G_ADDR, None, true)];
    let r = [p("a@msinp.com")];
    let c = pick_new_from(&r, &owner_rules(), &only_google, opts()).unwrap();
    assert_eq!(c.identity.email, G_ADDR);
    assert_eq!(
        c.reason,
        Reason::RuleIdentityMissing {
            identity_email: M_ADDR.into()
        }
    );

    let mut rules = owner_rules();
    rules.rules.push(DomainRule {
        domains: vec!["workspace.example".into()],
        identity_email: G_ADDR.into(),
    });
    let r = [p("a@msinp.com"), p("b@workspace.example")];
    let c = pick_new_from(&r, &rules, &owner(), opts()).unwrap();
    assert!(matches!(c.reason, Reason::ConflictingRules { .. }));
    assert_eq!(c.identity.email, G_ADDR);
    // Two rules that name the same identity are not a conflict.
    rules.rules[1].identity_email = "OWNER@msinp.com".into();
    let c = pick_new_from(&r, &rules, &owner(), opts()).unwrap();
    assert_eq!(c.identity.email, M_ADDR);
}

#[test]
fn identity_new_rule_domain_spelling_is_lenient() {
    let rules = DomainRules::new(vec![DomainRule {
        domains: vec!["@MSINP.com".into(), ".msi.com.np".into()],
        identity_email: M_ADDR.into(),
    }]);
    let r = [p("a@msinp.com"), p("b@msi.com.np")];
    assert_eq!(
        pick_new_from(&r, &rules, &owner(), opts())
            .unwrap()
            .identity
            .email,
        M_ADDR
    );
}

// ---- CMP-10 mismatch -------------------------------------------------------

#[test]
fn identity_mismatch_warning() {
    let ids = owner();
    let t = [msg("1", G, 10, "x@acme.com", &[G_ADDR])];
    let chosen = reply(&t, &ids).identity;
    assert_eq!(from_mismatch_warning(&t, &chosen, &ids, opts()), None);
    let w = from_mismatch_warning(&t, &ids[1], &ids, opts()).unwrap();
    assert_eq!(
        (w.chosen_email.as_str(), w.thread_email.as_str()),
        (M_ADDR, G_ADDR)
    );
    // Case-only difference is not a mismatch.
    let mut upper = ids[0].clone();
    upper.email = G_ADDR.to_uppercase();
    assert_eq!(from_mismatch_warning(&t, &upper, &ids, opts()), None);
    // No evidence (list mail, new thread) → never warn.
    let list = [msg("1", G, 10, "l@l.example", &["l@l.example"])];
    assert_eq!(from_mismatch_warning(&list, &ids[1], &ids, opts()), None);
    assert_eq!(from_mismatch_warning(&[], &ids[1], &ids, opts()), None);
    // Thread of own sends: warn when switching away from the address used.
    let sent = [msg("1", M, 10, M_ADDR, &["x@acme.com"])];
    let w = from_mismatch_warning(&sent, &ids[0], &ids, opts()).unwrap();
    assert_eq!(
        w.thread_reason,
        Reason::SentFrom {
            message_id: "1".into()
        }
    );
}

// ---- CMP-2 switcher ---------------------------------------------------------

#[test]
fn identity_switcher_default_first_dedup() {
    let mut ids = owner();
    ids[0].is_default = false;
    ids[1].is_default = true;
    ids.push(ident(M, "OWNER@msinp.com", None, false)); // duplicate
    ids.push(ident(G, "sales@workspace.example", None, false));
    let order: Vec<&str> = switcher_order(&ids, opts())
        .iter()
        .map(|i| i.email.as_str())
        .collect();
    assert_eq!(order, vec![M_ADDR, G_ADDR, "sales@workspace.example"]);
}

// ---- CMP-9 signatures --------------------------------------------------------

#[test]
fn identity_signature_block_and_key() {
    let ids = owner();
    let b = signature_block(&ids[1]).unwrap();
    assert_eq!(
        b,
        "<div data-peregrine-signature=\"owner@msinp.com\"><p>Owner — MSI</p></div>"
    );
    assert_eq!(extract_signature_key(&b).as_deref(), Some(M_ADDR));
    assert_eq!(signature_block(&ident(G, G_ADDR, Some("  "), false)), None);
    assert_eq!(signature_block(&ident(G, G_ADDR, None, false)), None);
}

#[test]
fn identity_signature_insert_new_and_before_quote() {
    let ids = owner();
    let out = apply_signature("<p>Hi</p>", Some(&ids[0]));
    assert!(out.starts_with("<p>Hi</p><div data-peregrine-signature=\"owner@workspace.example\">"));
    let body =
        "<p>Hi</p><div class=\"gmail_quote\">On Mon wrote:<blockquote>old</blockquote></div>";
    let out = apply_signature(body, Some(&ids[0]));
    let sig = out.find(SIGNATURE_ATTR).unwrap();
    assert!(sig < out.find("gmail_quote").unwrap());
    assert!(
        out.ends_with("<div class=\"gmail_quote\">On Mon wrote:<blockquote>old</blockquote></div>")
    );
    let body = "<p>Hi</p><BLOCKQUOTE>old</BLOCKQUOTE>";
    let out = apply_signature(body, Some(&ids[0]));
    assert!(out.find(SIGNATURE_ATTR).unwrap() < out.find("<BLOCKQUOTE").unwrap());
}

#[test]
fn identity_signature_switch_replaces_in_place() {
    let ids = owner();
    let body = "<p>Hi</p><div data-peregrine-signature=\"owner@workspace.example\"><div><b>Owner</b></div><div>Workspace</div></div><p>after</p><blockquote>q</blockquote>";
    let out = apply_signature(body, Some(&ids[1]));
    assert_eq!(
        out,
        "<p>Hi</p><div data-peregrine-signature=\"owner@msinp.com\"><p>Owner — MSI</p></div><p>after</p><blockquote>q</blockquote>"
    );
    assert_eq!(extract_signature_key(&out).as_deref(), Some(M_ADDR));
    // Idempotent: applying again does not duplicate.
    assert_eq!(apply_signature(&out, Some(&ids[1])), out);
    // Switching to an identity with no signature removes it; None too.
    let bare = ident(G, "sales@workspace.example", None, false);
    assert_eq!(
        apply_signature(&out, Some(&bare)),
        "<p>Hi</p><p>after</p><blockquote>q</blockquote>"
    );
    assert_eq!(
        remove_signature(&out),
        "<p>Hi</p><p>after</p><blockquote>q</blockquote>"
    );
    assert_eq!(apply_signature(&out, None), remove_signature(&out));
}

#[test]
fn identity_signature_case_insensitive_and_duplicates() {
    let ids = owner();
    let body = "<p>x</p><DIV Data-Peregrine-Signature='a@b.com'>one</DIV><div data-peregrine-signature=\"c@d.com\">two</div>";
    assert_eq!(extract_signature_key(body).as_deref(), Some("a@b.com"));
    let out = apply_signature(body, Some(&ids[0]));
    assert_eq!(out.matches(SIGNATURE_ATTR).count(), 1);
    assert!(out.starts_with("<p>x</p><div data-peregrine-signature=\"owner@workspace.example\">"));
}

#[test]
fn identity_signature_unbalanced_block_left_alone() {
    let body = "<p>x</p><div data-peregrine-signature=\"a@b.com\"><div>never closed";
    assert_eq!(remove_signature(body), body);
    // Attribute text outside a div tag is not a signature.
    let body = "<p>data-peregrine-signature is a word</p>";
    assert_eq!(remove_signature(body), body);
    assert_eq!(extract_signature_key(body), None);
}

#[test]
fn identity_signature_attr_is_escaped() {
    let id = ident(G, "a\"b@x.com", Some("s"), false);
    let b = signature_block(&id).unwrap();
    assert!(b.contains("a&quot;b@x.com"));
    assert_eq!(extract_signature_key(&b).as_deref(), Some("a\"b@x.com"));
}
