//! The chips reply as it streams (docs/ai-speed-and-cost.md §2.3): a tolerant scanner fed the
//! provider's text deltas that yields each element of the top-level `heads` array as soon as its
//! closing brace arrives, so a chip can be painted while the rest of the reply (asks, plans) is
//! still being written. It never yields a partial element; escaped quotes and braces inside
//! strings are skipped; a stream that ends early has yielded only complete heads; when `heads`
//! is not the first property (a provider that does not keep schema order) nothing is yielded
//! until it arrives, and the final parse of the whole text stays the source of truth.
//!
//! Cost per chunk is linear in the chunk's length (each byte is looked at once).

use super::WireHead;

#[derive(Debug, Default)]
pub struct Partial {
    buf: String,
    /// Bytes of `buf` already scanned.
    pos: usize,
    depth: usize,
    in_str: bool,
    esc: bool,
    /// Start of the string being read at depth 1 (a property name, perhaps).
    str_start: usize,
    /// The last complete string at depth 1, and whether a `:` followed it.
    last_key: Option<String>,
    after_colon: bool,
    /// Inside the top-level `heads` array (its `[` is at depth 2).
    in_heads: bool,
    heads_done: bool,
    /// Start of the head object being read.
    elem_start: Option<usize>,
    yielded: usize,
    /// The top-level `language` value, once it has arrived (it comes before `heads`).
    language: Option<String>,
}

impl Partial {
    pub fn new() -> Self {
        Self::default()
    }

    /// Heads yielded so far.
    pub fn count(&self) -> usize {
        self.yielded
    }

    /// The reply's `language`, when it has arrived (the schema puts it before the heads, so a
    /// chip picked while the rest streams is drafted in the right language).
    pub fn language(&self) -> Option<&str> {
        self.language.as_deref()
    }

    /// Whether the `heads` array has closed (every head is out).
    pub fn heads_done(&self) -> bool {
        self.heads_done
    }

    /// Feed a delta; returns the heads completed by it, in order.
    pub fn push(&mut self, delta: &str) -> Vec<WireHead> {
        self.buf.push_str(delta);
        let mut out = Vec::new();
        if self.heads_done {
            self.pos = self.buf.len();
            return out;
        }
        let bytes = self.buf.as_bytes();
        let mut i = self.pos;
        while i < bytes.len() {
            let b = bytes[i];
            if self.in_str {
                if self.esc {
                    self.esc = false;
                } else if b == b'\\' {
                    self.esc = true;
                } else if b == b'"' {
                    self.in_str = false;
                    if self.depth == 1 {
                        if self.after_colon && self.last_key.as_deref() == Some("language") {
                            // The value, quotes included, decoded as JSON (escapes resolved).
                            self.language = serde_json::from_str::<String>(&self.buf[self.str_start - 1..=i]).ok().map(|l| l.trim().to_string()).filter(|l| !l.is_empty());
                            self.last_key = None;
                        } else {
                            self.last_key = Some(self.buf[self.str_start..i].to_string());
                        }
                        self.after_colon = false;
                    }
                }
                i += 1;
                continue;
            }
            match b {
                b'"' => {
                    self.in_str = true;
                    self.str_start = i + 1;
                }
                b':' if self.depth == 1 => self.after_colon = true,
                b'{' | b'[' => {
                    self.depth += 1;
                    if self.depth == 2 && b == b'[' && self.after_colon && self.last_key.as_deref() == Some("heads") {
                        self.in_heads = true;
                    } else if self.depth == 3 && self.in_heads && b == b'{' {
                        self.elem_start = Some(i);
                    }
                }
                b'}' | b']' => {
                    if self.depth == 3 && self.in_heads && b == b'}' {
                        if let Some(s) = self.elem_start.take()
                            && let Ok(h) = serde_json::from_str::<WireHead>(&self.buf[s..=i])
                        {
                            out.push(h);
                            self.yielded += 1;
                        }
                    } else if self.depth == 2 && self.in_heads && b == b']' {
                        self.in_heads = false;
                        self.heads_done = true;
                    }
                    self.depth = self.depth.saturating_sub(1);
                    if self.depth <= 1 {
                        self.after_colon = false;
                    }
                }
                b',' if self.depth == 1 => {
                    self.after_colon = false;
                    self.last_key = None;
                }
                _ => {}
            }
            i += 1;
            if self.heads_done {
                break;
            }
        }
        self.pos = i;
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const REPLY: &str = r#"{"heads": [{"label": "Approve PO-4471", "intent": "approve", "p": 0.6, "mode": "reply", "needs_kind": "none"}, {"label": "Hold, need \"GRN\" {first}", "intent": "defer", "p": 0.3, "mode": "reply", "needs_kind": "text"}, {"label": "Ask Sita to release", "intent": "delegate", "p": 0.1, "mode": "forward", "needs_kind": "none"}], "language": "English", "no_reply": {"p": 0.0, "why": ""}, "asks": [], "plans": [{"to": [], "add_cc": [], "drop_cc": [], "answers": [], "brief": {"stance": "x", "points": [], "commitments": []}, "needs": null, "risk": "low"}]}"#;

    fn labels(h: &[WireHead]) -> Vec<String> {
        h.iter().map(|h| h.label.clone()).collect()
    }

    #[test]
    fn heads_arrive_one_by_one_at_every_chunk_boundary() {
        let want = ["Approve PO-4471", "Hold, need \"GRN\" {first}", "Ask Sita to release"];
        // Every split point, and byte-by-byte (char boundaries only: the reply is ASCII).
        for cut in 0..REPLY.len() {
            let mut p = Partial::new();
            let mut got = p.push(&REPLY[..cut]);
            got.extend(p.push(&REPLY[cut..]));
            assert_eq!(labels(&got), want, "cut at {cut}");
            assert!(p.heads_done());
        }
        let mut p = Partial::new();
        let mut order = Vec::new();
        for (i, ch) in REPLY.char_indices() {
            for h in p.push(&ch.to_string()) {
                order.push((h.label, i));
            }
        }
        assert_eq!(order.len(), 3);
        // Each head is out the moment its closing brace is, well before the plans.
        let plans_at = REPLY.find("\"plans\"").unwrap();
        assert!(order.iter().all(|(_, at)| *at < plans_at));
        assert_eq!(REPLY.as_bytes()[order[0].1], b'}');
    }

    #[test]
    fn language_before_the_heads_is_read_at_every_chunk_boundary() {
        let r = r#"{"language": "Nepali \"ne\"", "n_asks": 1, "heads": [{"label": "Approve PO-4471", "intent": "approve", "p": 0.6, "mode": "reply", "needs_kind": "none"}], "plans": []}"#;
        for cut in 0..r.len() {
            let mut p = Partial::new();
            let mut got = p.push(&r[..cut]);
            got.extend(p.push(&r[cut..]));
            assert_eq!(labels(&got), ["Approve PO-4471"], "cut at {cut}");
            assert_eq!(p.language(), Some("Nepali \"ne\""), "cut at {cut}");
        }
        // A `language` key nested deeper is not the reply's.
        let mut p = Partial::new();
        p.push(r#"{"asks": [{"language": "Hindi"}], "heads": ["#);
        assert_eq!(p.language(), None);
    }

    #[test]
    fn truncated_stream_yields_only_complete_heads() {
        let cut = REPLY.find("Ask Sita").unwrap();
        let mut p = Partial::new();
        let got = p.push(&REPLY[..cut]);
        assert_eq!(got.len(), 2);
        assert!(!p.heads_done());
        assert_eq!(p.count(), 2);
    }

    #[test]
    fn out_of_order_properties_yield_nothing_early() {
        let late = r#"{"language": "English", "asks": [{"id": "a1", "options": [{"label": "heads"}]}], "plans": [{"brief": {"heads": [{"label": "x"}]}}], "heads": [{"label": "Confirm Tue 3 pm", "intent": "confirm", "p": 1, "mode": "reply", "needs_kind": "none"}]}"#;
        let mut p = Partial::new();
        let cut = late.rfind("\"heads\"").unwrap();
        assert!(p.push(&late[..cut]).is_empty(), "a nested `heads` key is not the top-level one");
        assert_eq!(labels(&p.push(&late[cut..])), ["Confirm Tue 3 pm"]);
    }

    #[test]
    fn fences_and_junk_heads_are_tolerated() {
        let mut p = Partial::new();
        let got = p.push("```json\n{\"heads\": [{\"label\": 5}, {\"label\": \"Decline\", \"intent\": \"decline\"}]}\n```");
        // A head whose label is not a string still parses leniently; nothing panics.
        assert_eq!(got.len(), 2);
        assert_eq!(got[1].label, "Decline");
    }
}
