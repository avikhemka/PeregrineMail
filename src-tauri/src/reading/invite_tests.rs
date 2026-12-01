//! READ-7 invitation parser and the thread_get wiring (fixtures in tests/fixtures/ics).

use std::path::PathBuf;

use super::invite::{self, recurrence_text};
use crate::types::{FileRef, InviteView};

fn fixture(name: &str) -> String {
    let p = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../tests/fixtures/ics").join(name);
    std::fs::read_to_string(&p).unwrap_or_else(|e| panic!("{p:?}: {e}"))
}

fn parse(name: &str) -> InviteView {
    invite::parse(&fixture(name)).unwrap_or_else(|| panic!("{name} did not parse"))
}

#[test]
fn google_request_with_vtimezone_and_folded_lines() {
    let v = parse("google-request-tzid.ics");
    assert_eq!(v.method, "REQUEST");
    assert_eq!(v.kind, "request");
    assert!(!v.cancelled && !v.all_day);
    assert_eq!(v.summary.as_deref(), Some("Design sync"));
    let s = v.start.as_ref().unwrap();
    assert_eq!((s.date.as_str(), s.time.as_deref(), s.tzid.as_deref()), ("2026-07-14", Some("09:30"), Some("America/New_York")));
    // 09:30 EDT (UTC-4, the DAYLIGHT rule) = 13:30 UTC.
    assert_eq!(s.epoch, Some(1_784_035_800));
    assert_eq!(v.end.as_ref().unwrap().epoch, Some(1_784_035_800 + 3600));
    // Escaped comma in TEXT.
    assert_eq!(v.location.as_deref(), Some("Room 3, Floor 2"));
    let o = v.organizer.as_ref().unwrap();
    assert_eq!((o.name.as_deref(), o.email.as_deref()), (Some("Priya Shah"), Some("priya@acme-workspace.test")));
    assert_eq!(v.attendee_total, 3);
    // Folded parameter values, quoted CN with a comma, PARTSTAT/ROLE lower-cased.
    assert_eq!(v.attendees[0].name.as_deref(), Some("Priya Shah"));
    assert_eq!(v.attendees[0].status.as_deref(), Some("accepted"));
    assert_eq!(v.attendees[1].email.as_deref(), Some("alex@acme-workspace.test"));
    assert_eq!(v.attendees[1].name, None, "a CN equal to the address is dropped");
    assert_eq!(v.attendees[2].name.as_deref(), Some("Lee, Sam"));
    assert_eq!(v.attendees[2].role.as_deref(), Some("opt-participant"));
    assert_eq!(v.recurrence.as_deref(), Some("Weekly on Tue, Thu, until 31 Dec 2026"));
    assert_eq!(v.video_url.as_deref(), Some("https://meet.google.com/abc-defg-hij"));
}

#[test]
fn outlook_update_with_windows_zone_and_teams_link() {
    let v = parse("outlook-update-windows-tz.ics");
    assert_eq!(v.kind, "updated", "REQUEST with SEQUENCE > 0");
    assert_eq!(v.sequence, 2);
    let s = v.start.as_ref().unwrap();
    // Windows name mapped to IANA for display; the VTIMEZONE gives CET (+1) in December.
    assert_eq!(s.tzid.as_deref(), Some("Europe/Berlin"));
    assert_eq!(s.epoch, Some(1_796_302_800));
    assert!(v.video_url.as_deref().unwrap().starts_with("https://teams.microsoft.com/l/meetup-join/"));
    assert_eq!(v.location.as_deref(), Some("Microsoft Teams Meeting"));
    assert_eq!(v.attendees[0].status.as_deref(), Some("needs-action"));
}

#[test]
fn cancel_in_utc_with_zoom_location() {
    let v = parse("cancel-utc.ics");
    assert!(v.cancelled);
    assert_eq!(v.kind, "cancelled");
    let s = v.start.as_ref().unwrap();
    assert_eq!((s.tzid.as_deref(), s.epoch), (Some("UTC"), Some(1_796_490_000)));
    assert_eq!(v.end.as_ref().unwrap().epoch, Some(1_796_491_800));
    assert_eq!(v.organizer.as_ref().unwrap().email.as_deref(), Some("boss@example.test"));
    assert_eq!(v.organizer.as_ref().unwrap().name, None);
    assert!(v.video_url.as_deref().unwrap().starts_with("https://us02web.zoom.us/j/123456789"));
}

#[test]
fn all_day_end_is_inclusive_and_single_days_have_no_end() {
    let v = parse("all-day.ics");
    assert!(v.all_day);
    assert_eq!(v.method, "PUBLISH");
    assert_eq!(v.kind, "event");
    let s = v.start.as_ref().unwrap();
    assert_eq!((s.date.as_str(), s.time.as_deref(), s.epoch), ("2026-12-24", None, None));
    assert_eq!(v.end.as_ref().unwrap().date, "2026-12-26");

    let one = "BEGIN:VCALENDAR\nBEGIN:VEVENT\nDTSTART;VALUE=DATE:20260301\nDTEND;VALUE=DATE:20260302\nSUMMARY:Day off\nEND:VEVENT\nEND:VCALENDAR\n";
    let v = invite::parse(one).unwrap();
    assert!(v.all_day && v.end.is_none());
    // DURATION instead of DTEND (all-day, 2 days → last day is the 2nd).
    let dur = "BEGIN:VCALENDAR\nBEGIN:VEVENT\nDTSTART;VALUE=DATE:20260228\nDURATION:P2D\nSUMMARY:Trip\nEND:VEVENT\nEND:VCALENDAR\n";
    assert_eq!(invite::parse(dur).unwrap().end.unwrap().date, "2026-03-01");
}

#[test]
fn duration_floating_and_unknown_zone() {
    let src = "BEGIN:VCALENDAR\r\nMETHOD:REQUEST\r\nBEGIN:VEVENT\r\nDTSTART:20260115T140000Z\r\nDURATION:PT1H30M\r\nSUMMARY:Call\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
    let v = invite::parse(src).unwrap();
    assert_eq!(v.end.unwrap().epoch, Some(1_768_485_600 + 5400));

    // Floating time: no zone, no epoch (the UI shows it as local wall time).
    let src = "BEGIN:VCALENDAR\nBEGIN:VEVENT\nDTSTART:20260115T140000\nSUMMARY:Lunch\nEND:VEVENT\nEND:VCALENDAR";
    let s = invite::parse(src).unwrap().start.unwrap();
    assert_eq!((s.tzid, s.epoch, s.time.as_deref()), (None, None, Some("14:00")));

    // A TZID the file doesn't define: passed to the UI (Mozilla prefix dropped), no epoch.
    let src = "BEGIN:VCALENDAR\nBEGIN:VEVENT\nDTSTART;TZID=/mozilla.org/20070129_1/Europe/Paris:20260115T140000\nDURATION:PT1H\nSUMMARY:x\nEND:VEVENT\nEND:VCALENDAR";
    let v = invite::parse(src).unwrap();
    let s = v.start.unwrap();
    assert_eq!((s.tzid.as_deref(), s.epoch), (Some("Europe/Paris"), None));
    assert_eq!(v.end.unwrap().time.as_deref(), Some("15:00"));
}

#[test]
fn recurrence_in_words() {
    assert_eq!(recurrence_text("FREQ=DAILY"), "Daily");
    assert_eq!(recurrence_text("FREQ=DAILY;INTERVAL=3;COUNT=5"), "Every 3 days, 5 times");
    assert_eq!(recurrence_text("FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR"), "Every weekday");
    assert_eq!(recurrence_text("FREQ=WEEKLY;INTERVAL=2;BYDAY=WE"), "Every 2 weeks on Wed");
    assert_eq!(recurrence_text("FREQ=MONTHLY;BYDAY=-1FR"), "Monthly on the last Fri");
    assert_eq!(recurrence_text("FREQ=MONTHLY;BYDAY=2TU"), "Monthly on the 2nd Tue");
    assert_eq!(recurrence_text("FREQ=MONTHLY;BYMONTHDAY=15"), "Monthly on day 15");
    assert_eq!(recurrence_text("FREQ=YEARLY"), "Yearly");
    assert_eq!(recurrence_text("FREQ=SECONDLY"), "Repeats");
    assert_eq!(recurrence_text("garbage"), "Repeats");
    // Hostile values: no panic, sensible text.
    assert_eq!(recurrence_text("FREQ=MONTHLY;BYDAY=-2147483648SU"), "Monthly");
    assert_eq!(recurrence_text("FREQ=WEEKLY;BYDAY=éx,MO"), "Weekly on Mon");
    assert_eq!(recurrence_text("FREQ=MONTHLY;BYDAY=-3MO"), "Monthly on the 3rd from last Mon");
    assert_eq!(recurrence_text("FREQ=DAILY;INTERVAL=0;COUNT=x;UNTIL=zz"), "Daily");
}

#[test]
fn reply_and_master_event_preferred() {
    let src = "BEGIN:VCALENDAR\nMETHOD:REPLY\nBEGIN:VEVENT\nRECURRENCE-ID:20260108T100000Z\nDTSTART:20260108T110000Z\nSUMMARY:Moved instance\nEND:VEVENT\nBEGIN:VEVENT\nDTSTART:20260101T100000Z\nSUMMARY:Standup\nRRULE:FREQ=WEEKLY\nATTENDEE;PARTSTAT=DECLINED;CN=Ann:mailto:ann@example.test\nEND:VEVENT\nEND:VCALENDAR";
    let v = invite::parse(src).unwrap();
    assert_eq!(v.kind, "reply");
    assert_eq!(v.summary.as_deref(), Some("Standup"));
    assert_eq!(v.attendees[0].status.as_deref(), Some("declined"));
}

#[test]
fn malformed_input_is_none_never_a_panic() {
    let long_line = format!("BEGIN:VCALENDAR\nBEGIN:VEVENT\nSUMMARY:{}\nEND:VEVENT\nEND:VCALENDAR", "x".repeat(600 * 1024));
    let deep = "BEGIN:VCALENDAR\n".to_string() + &"BEGIN:X\n".repeat(50) + "BEGIN:VEVENT\nSUMMARY:a\nEND:VEVENT\n";
    let bad: Vec<String> = vec![
        String::new(),
        "hello world".into(),
        "BEGIN:VEVENT\nSUMMARY:no calendar\nEND:VEVENT".into(),
        "BEGIN:VCALENDAR\nEND:VCALENDAR".into(),
        "BEGIN:VCALENDAR\nBEGIN:VEVENT\nDTSTART:2026\nEND:VEVENT\nEND:VCALENDAR".into(),
        "BEGIN:VCALENDAR\nBEGIN:VEVENT\nDTSTART:20261340T250000Z\nEND:VEVENT\nEND:VCALENDAR".into(),
        long_line,
        deep,
        "\u{feff}\u{0}\u{1}BEGIN:VCALENDAR\n:::\n;;;\nBEGIN:VEVENT\n".into(),
    ];
    for b in &bad {
        assert!(invite::parse(b).is_none(), "{:?}", &b[..b.len().min(60)]);
    }
    // Truncated but with a usable event: still shown, missing parts just absent.
    let cut = "BEGIN:VCALENDAR\nBEGIN:VEVENT\nSUMMARY:Half\nDTSTART:20260101T100000Z\nDTEND:2026";
    assert!(invite::parse(cut).is_none(), "an unterminated VEVENT is dropped");
    // Huge DURATION / odd zone rules don't overflow.
    let big = "BEGIN:VCALENDAR\nBEGIN:VTIMEZONE\nTZID:Z1\nBEGIN:STANDARD\nDTSTART:16010101T030000\nTZOFFSETTO:+0100\nRRULE:FREQ=YEARLY;BYMONTH=99;BYDAY=-9999999999SU\nEND:STANDARD\nEND:VTIMEZONE\nBEGIN:VEVENT\nSUMMARY:Big\nDTSTART;TZID=Z1:20260101T100000\nDURATION:P99999999999999W\nEND:VEVENT\nEND:VCALENDAR";
    let v = invite::parse(big).unwrap();
    assert_eq!(v.end, None);
    assert!(v.start.unwrap().epoch.is_some());
    let odd = "BEGIN:VCALENDAR\nBEGIN:VEVENT\nSUMMARY:Odd\nDTSTART;TZID=Nowhere/Zone:20260101T100000\nDTEND:nonsense\nDURATION:PXYZ\nATTENDEE;CN=\"unterminated:mailto:x\nORGANIZER:javascript:alert(1)\nURL:https://evil.example/meet.google.com\nLOCATION:http://zoom.us/j/1\nEND:VEVENT\nEND:VCALENDAR";
    let v = invite::parse(odd).unwrap();
    assert_eq!(v.summary.as_deref(), Some("Odd"));
    assert_eq!(v.end, None);
    assert_eq!(v.organizer, None, "no address, no name");
    assert_eq!(v.video_url, None, "only https links to known meeting hosts");
    // Fuzz-ish: every prefix of a real file parses or is None without panicking.
    let g = fixture("google-request-tzid.ics");
    for i in (0..g.len()).step_by(7) {
        if g.is_char_boundary(i) {
            let _ = invite::parse(&g[..i]);
        }
    }
}

#[test]
fn calendar_file_detection() {
    assert!(invite::is_calendar("text/calendar; method=REQUEST", "invite.ics"));
    assert!(invite::is_calendar("application/ics", "x"));
    assert!(invite::is_calendar("application/octet-stream", "Meeting.ICS"));
    assert!(!invite::is_calendar("application/pdf", "a.pdf"));
}

// ---- wiring: File row + engine files dir → invite ------------------------------------------------

fn file_ref(id: &str, name: &str, ct: &str) -> FileRef {
    FileRef { id: id.into(), filename: name.into(), size: 10, content_type: ct.into(), content_id: None }
}

#[test]
fn message_with_calendar_file_gets_an_invite() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("files");
    let c = rusqlite::Connection::open_in_memory().unwrap();
    c.execute_batch(
        "CREATE TABLE File (id VARCHAR(40) PRIMARY KEY, version INTEGER, data BLOB, accountId VARCHAR(8), filename TEXT);
         INSERT INTO File VALUES ('cal1abcd', 1, '{\"id\":\"cal1abcd\",\"messageId\":\"m1\",\"filename\":\"Event.ics\",\"size\":10,\"contentType\":\"text/calendar\"}', 'acc', 'Event.ics');
         INSERT INTO File VALUES ('pdf1abcd', 1, '{\"id\":\"pdf1abcd\",\"messageId\":\"m2\",\"filename\":\"a.pdf\",\"size\":10,\"contentType\":\"application/pdf\"}', 'acc', 'a.pdf');
         INSERT INTO File VALUES ('cal2abcd', 1, '{\"id\":\"cal2abcd\",\"messageId\":\"m3\",\"filename\":\"Event.ics\",\"size\":10,\"contentType\":\"text/calendar\"}', 'acc', 'Event.ics');",
    )
    .unwrap();
    let on_disk = root.join("ca/l1/cal1abcd/Event.ics");
    std::fs::create_dir_all(on_disk.parent().unwrap()).unwrap();
    std::fs::write(&on_disk, fixture("cancel-utc.ics")).unwrap();

    let v = invite::for_message(&c, &root, &[file_ref("cal1abcd", "Event.ics", "text/calendar")]).unwrap();
    assert!(v.cancelled);
    // No calendar file → None.
    assert!(invite::for_message(&c, &root, &[file_ref("pdf1abcd", "a.pdf", "application/pdf")]).is_none());
    // Calendar file not downloaded yet → None (nothing is fetched).
    assert!(invite::for_message(&c, &root, &[file_ref("cal2abcd", "Event.ics", "text/calendar")]).is_none());
    // Too large → None.
    std::fs::write(&on_disk, vec![b'x'; (invite::MAX_ICS_BYTES + 1) as usize]).unwrap();
    assert!(invite::for_message(&c, &root, &[file_ref("cal1abcd", "Event.ics", "text/calendar")]).is_none());
}

#[test]
fn invite_is_on_the_wire_in_camel_case() {
    let v = parse("cancel-utc.ics");
    let r = crate::types::MessageReading { invite: Some(v), ..Default::default() };
    let j = serde_json::to_value(&r).unwrap();
    assert_eq!(j["invite"]["kind"], "cancelled");
    assert_eq!(j["invite"]["start"]["epoch"], 1_796_490_000);
    assert!(j["invite"].get("videoUrl").is_some());
    assert!(j["invite"].get("attendeeTotal").is_some());
    let none = serde_json::to_value(crate::types::MessageReading::default()).unwrap();
    assert!(none["invite"].is_null());
}

// ---- review additions ---------------------------------------------------------------------------

#[test]
fn byte_order_mark_is_not_part_of_the_first_line() {
    let src = format!("\u{feff}{}", fixture("cancel-utc.ics"));
    assert!(invite::parse(&src).unwrap().cancelled);
}

#[test]
fn a_huge_guest_list_keeps_the_title_and_counts_everyone() {
    // 700 ATTENDEE lines before SUMMARY / DTSTART: both survive, the total is exact.
    let mut src = String::from("BEGIN:VCALENDAR\nMETHOD:REQUEST\nBEGIN:VEVENT\n");
    for i in 0..700 {
        src.push_str(&format!("ATTENDEE;PARTSTAT=ACCEPTED:mailto:p{i}@example.test\n"));
    }
    src.push_str("SUMMARY:All hands\nDTSTART:20260115T140000Z\nEND:VEVENT\nEND:VCALENDAR\n");
    let v = invite::parse(&src).unwrap();
    assert_eq!(v.summary.as_deref(), Some("All hands"));
    assert_eq!(v.start.unwrap().epoch, Some(1_768_485_600));
    assert_eq!(v.attendee_total, 700);
    assert_eq!(v.attendees.len(), 200);
    assert_eq!(v.attendees[199].email.as_deref(), Some("p199@example.test"));
}

#[test]
fn video_link_deep_in_a_long_description_is_found_whole() {
    // Teams writes its join link after a long preamble; the display cap must not cut it.
    let pad = "Lorem ipsum dolor sit amet\\n".repeat(120);
    let src = format!(
        "BEGIN:VCALENDAR\nBEGIN:VEVENT\nSUMMARY:Long\nDTSTART:20260115T140000Z\nDESCRIPTION:{pad}Join: <https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc%40thread.v2/0?context=%7b%22Tid%22%3a%22x%22%7d>\\nmore\nEND:VEVENT\nEND:VCALENDAR\n"
    );
    assert!(pad.len() > 2_500);
    let v = invite::parse(&src).unwrap();
    assert_eq!(
        v.video_url.as_deref(),
        Some("https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc%40thread.v2/0?context=%7b%22Tid%22%3a%22x%22%7d")
    );
    // Look-alike hosts, credentials and non-https never qualify.
    for bad in [
        "https://meet.google.com.evil.example/abc",
        "https://evilzoom.us/j/1",
        "https://user:pw@zoom.us/j/1",
        "https://zoom.us@evil.example/j/1",
        "http://teams.microsoft.com/l/1",
        "javascript:https://zoom.us/j/1",
    ] {
        let src = format!("BEGIN:VCALENDAR\nBEGIN:VEVENT\nSUMMARY:x\nLOCATION:{bad}\nEND:VEVENT\nEND:VCALENDAR\n");
        let got = invite::parse(&src).unwrap().video_url;
        // "javascript:https://zoom.us/j/1" contains a genuine https zoom link; that is all that is kept.
        if bad.starts_with("javascript:") {
            assert_eq!(got.as_deref(), Some("https://zoom.us/j/1"));
        } else {
            assert_eq!(got, None, "{bad}");
        }
    }
}

fn message(id: &str, body: Option<&str>, files: Vec<FileRef>) -> crate::types::MessageView {
    crate::types::MessageView {
        id: id.into(),
        account_id: "acc".into(),
        from: Vec::new(),
        to: Vec::new(),
        cc: Vec::new(),
        date: 0,
        unread: false,
        starred: false,
        draft: false,
        snippet: String::new(),
        body_html: body.map(str::to_string),
        has_remote_content: false,
        files,
        reading: Default::default(),
    }
}

#[test]
fn cache_attaches_only_downloaded_messages_and_remembers_parses() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("files");
    let c = rusqlite::Connection::open_in_memory().unwrap();
    c.execute_batch("CREATE TABLE File (id VARCHAR(40) PRIMARY KEY, version INTEGER, data BLOB, accountId VARCHAR(8), filename TEXT);").unwrap();
    let add = |id: &str, name: &str, ct: &str| {
        c.execute(
            "INSERT INTO File VALUES (?1, 1, ?2, 'acc', ?3)",
            rusqlite::params![id, serde_json::json!({"id": id, "messageId": "m", "filename": name, "size": 10, "contentType": ct}).to_string(), name],
        )
        .unwrap();
    };
    let write = |id: &str, name: &str, body: &str| {
        let p = root.join(&id[0..2]).join(&id[2..4]).join(id).join(name);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(&p, body).unwrap();
        p
    };
    add("aaaa0001", "Event.ics", "text/calendar; method=REQUEST");
    add("bbbb0002", "notes.ics", "application/octet-stream");
    add("cccc0003", "Event.ics", "text/calendar");
    add("dddd0004", "Event.ics", "text/calendar");
    let cal = |id: &str, name: &str, ct: &str| file_ref(id, name, ct);
    let detail = || crate::types::ThreadDetail {
        id: "t".into(),
        account_id: "acc".into(),
        subject: "s".into(),
        messages: vec![
            // Body not downloaded: never looked at, even though its file is on disk.
            message("m0", None, vec![cal("aaaa0001", "Event.ics", "text/calendar; method=REQUEST")]),
            // A junk .ics first in the list and a real text/calendar part after it.
            message("m1", Some("<p>hi</p>"), vec![cal("bbbb0002", "notes.ics", "application/octet-stream"), cal("aaaa0001", "Event.ics", "text/calendar; method=REQUEST")]),
            // Calendar file not on disk yet.
            message("m2", Some(""), vec![cal("cccc0003", "Event.ics", "text/calendar")]),
            // The only calendar file is on disk but is not an invitation.
            message("m3", Some(""), vec![cal("dddd0004", "Event.ics", "text/calendar")]),
            message("m4", Some(""), vec![file_ref("pdf1abcd", "a.pdf", "application/pdf")]),
        ],
    };
    let first = write("aaaa0001", "Event.ics", &fixture("cancel-utc.ics"));
    write("bbbb0002", "notes.ics", "not a calendar");
    write("dddd0004", "Event.ics", "BEGIN:VCALENDAR\nEND:VCALENDAR\n");

    let cache = invite::Cache::default();
    let mut d = detail();
    assert!(invite::Cache::wanted(&d));
    cache.attach(&c, &root, &mut d);
    let got: Vec<bool> = d.messages.iter().map(|m| m.reading.invite.is_some()).collect();
    assert_eq!(got, [false, true, false, false, false]);
    assert!(d.messages[1].reading.invite.as_ref().unwrap().cancelled);
    // aaaa0001 (parsed) and dddd0004 (present, no invitation) are remembered; the missing file
    // is not, and the junk .ics after the text/calendar part was never read.
    assert_eq!(cache.len(), 2);

    // The engine writes the missing file later: the next thread_get shows it.
    write("cccc0003", "Event.ics", &fixture("all-day.ics"));
    // A remembered parse needs no file.
    std::fs::remove_file(&first).unwrap();
    let mut d = detail();
    cache.attach(&c, &root, &mut d);
    assert!(d.messages[1].reading.invite.as_ref().unwrap().cancelled);
    assert!(d.messages[2].reading.invite.as_ref().unwrap().all_day);
    assert!(d.messages[0].reading.invite.is_none());

    // A text/calendar part that does not parse falls back to the attached .ics.
    add("eeee0005", "Event.ics", "text/calendar");
    add("ffff0006", "invite.ics", "application/ics");
    write("eeee0005", "Event.ics", "garbage");
    write("ffff0006", "invite.ics", &fixture("google-request-tzid.ics"));
    let mut d = crate::types::ThreadDetail {
        id: "t2".into(),
        account_id: "acc".into(),
        subject: "s".into(),
        messages: vec![message("m5", Some(""), vec![cal("ffff0006", "invite.ics", "application/ics"), cal("eeee0005", "Event.ics", "text/calendar")])],
    };
    cache.attach(&c, &root, &mut d);
    assert_eq!(d.messages[0].reading.invite.as_ref().unwrap().summary.as_deref(), Some("Design sync"));

    // Nothing to do for conversations without calendar files or without downloaded bodies.
    let none = crate::types::ThreadDetail {
        id: "t3".into(),
        account_id: "acc".into(),
        subject: "s".into(),
        messages: vec![message("m6", Some(""), vec![file_ref("pdf1abcd", "a.pdf", "application/pdf")]), message("m7", None, vec![cal("aaaa0001", "Event.ics", "text/calendar")])],
    };
    assert!(!invite::Cache::wanted(&none));
}

#[test]
fn mutated_files_never_panic() {
    // Deterministic byte-level mutations of the real fixtures (xorshift): replace, delete,
    // duplicate and splice in hostile fragments. The parser may return anything but must return.
    let frags: [&[u8]; 12] = [
        b"\r\n ", b":", b";", b"\"", b"\\", b"=", b"BEGIN:VEVENT\n", b"END:VTIMEZONE\n", b"-99999999999", b"\xc3\xa9", b"\xff\xfe", b"T",
    ];
    let mut x: u64 = 0x9e37_79b9_7f4a_7c15;
    let mut next = move || {
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        x
    };
    for name in ["google-request-tzid.ics", "outlook-update-windows-tz.ics", "cancel-utc.ics", "all-day.ics"] {
        let base = fixture(name).into_bytes();
        for _ in 0..1500 {
            let mut b = base.clone();
            for _ in 0..(1 + next() % 6) {
                if b.is_empty() {
                    break;
                }
                let at = (next() % b.len() as u64) as usize;
                match next() % 4 {
                    0 => b[at] = (next() % 256) as u8,
                    1 => {
                        b.remove(at);
                    }
                    2 => {
                        let end = (at + (next() % 40) as usize).min(b.len());
                        let dup = b[at..end].to_vec();
                        b.splice(at..at, dup);
                    }
                    _ => {
                        let f = frags[(next() % frags.len() as u64) as usize];
                        b.splice(at..at, f.iter().copied());
                    }
                }
            }
            let _ = invite::parse(&String::from_utf8_lossy(&b));
        }
    }
}
