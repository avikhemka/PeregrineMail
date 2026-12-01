//! Conservative CSS filtering for e-mail HTML: `style="..."` attributes and `<style>` sheets.
//!
//! This is a denylist over a tolerant tokenizer, not a full CSS parser. Anything that can
//! execute code or fetch a resource is removed: `expression()`, `javascript:`/`vbscript:`,
//! `behavior`/`-moz-binding`, `@import`, and every `url()`/`image-set()` whose target is not
//! `data:image/…` or `cid:`. Remote URLs set the `remote` flag so the UI can offer
//! "load remote content". `position: fixed` is dropped so a message cannot pin content over
//! the reading pane. The iframe CSP (`img-src data: cid:`) is the second line of defence.

/// Sanitise the body of a `style` attribute (a declaration list).
pub fn sanitize_declarations(input: &str, remote: &mut bool) -> String {
    let src = strip_comments(input);
    let mut out = String::with_capacity(src.len());
    for decl in split_top_level(&src, b';') {
        if let Some((prop, value)) = sanitize_declaration(decl, remote) {
            if !out.is_empty() {
                out.push(';');
            }
            out.push_str(&prop);
            out.push(':');
            out.push_str(value);
        }
    }
    out
}

fn sanitize_declaration<'a>(decl: &'a str, remote: &mut bool) -> Option<(String, &'a str)> {
    let (prop, value) = decl.split_once(':')?;
    let prop = prop.trim().to_ascii_lowercase();
    let value = value.trim();
    if prop.is_empty()
        || value.is_empty()
        || !prop.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
    {
        return None;
    }
    if matches!(prop.as_str(), "behavior" | "-moz-binding" | "-ms-behavior") {
        return None;
    }
    let norm = normalize(value);
    const BAD: [&str; 6] = ["expression(", "javascript:", "vbscript:", "-moz-binding", "behavior:", "@import"];
    if BAD.iter().any(|b| norm.contains(b)) || norm.contains('<') {
        return None;
    }
    if prop == "position" && norm.contains("fixed") {
        return None;
    }
    if norm.contains("url(") || norm.contains("image-set(") || norm.contains("image(") || norm.contains("src(") {
        // Escapes could hide a URL from the raw-text scan below; refuse those outright.
        if value.contains('\\') {
            return None;
        }
        if !urls_ok(&norm, remote) {
            return None;
        }
    }
    Some((prop, value))
}

/// Check every `url(...)` in an already-normalised value. Allowed: `data:image/…`, `cid:`.
fn urls_ok(norm: &str, remote: &mut bool) -> bool {
    // image-set("a.png" 1x) / src("…") take bare strings: treat any string inside them as a URL.
    if norm.contains("image-set(") || norm.contains("src(") || norm.contains("image(") {
        let mut ok = true;
        for s in quoted_strings(norm) {
            ok &= url_target_ok(&s, remote);
        }
        if !ok {
            return false;
        }
    }
    let mut rest = norm;
    while let Some(i) = rest.find("url(") {
        let after = &rest[i + 4..];
        let end = after.find(')').unwrap_or(after.len());
        let target = after[..end].trim_matches(|c| c == '"' || c == '\'');
        if !url_target_ok(target, remote) {
            return false;
        }
        rest = &after[end.min(after.len())..];
    }
    true
}

fn url_target_ok(target: &str, remote: &mut bool) -> bool {
    let t = target.trim();
    if t.starts_with("data:image/") || t.starts_with("cid:") {
        return true;
    }
    if t.starts_with("http:") || t.starts_with("https:") || t.starts_with("//") {
        *remote = true;
    }
    false
}

fn quoted_strings(s: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut chars = s.chars();
    while let Some(c) = chars.next() {
        if c == '"' || c == '\'' {
            let mut buf = String::new();
            for d in chars.by_ref() {
                if d == c {
                    break;
                }
                buf.push(d);
            }
            out.push(buf);
        }
    }
    out
}

/// Lower-case, decode CSS escapes, and drop whitespace / control characters, so
/// `u\72l( j a v a …` style obfuscation is seen as the plain keyword.
fn normalize(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    let mut chars = value.chars().peekable();
    while let Some(c) = chars.next() {
        let c = if c == '\\' {
            let mut hex = String::new();
            while hex.len() < 6 {
                match chars.peek() {
                    Some(h) if h.is_ascii_hexdigit() => {
                        hex.push(*h);
                        chars.next();
                    }
                    _ => break,
                }
            }
            if hex.is_empty() {
                match chars.next() {
                    Some(n) => n,
                    None => break,
                }
            } else {
                if matches!(chars.peek(), Some(w) if w.is_whitespace()) {
                    chars.next();
                }
                u32::from_str_radix(&hex, 16).ok().and_then(char::from_u32).unwrap_or('\u{FFFD}')
            }
        } else {
            c
        };
        if c.is_whitespace() || c.is_control() || c == '\u{0}' {
            continue;
        }
        out.extend(c.to_lowercase());
    }
    out
}

fn strip_comments(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(i) = rest.find("/*") {
        out.push_str(&rest[..i]);
        out.push(' ');
        match rest[i + 2..].find("*/") {
            Some(j) => rest = &rest[i + 2 + j + 2..],
            None => return out,
        }
    }
    out.push_str(rest);
    out
}

/// Split on `sep` outside of strings, parentheses and braces.
fn split_top_level(s: &str, sep: u8) -> Vec<&str> {
    let b = s.as_bytes();
    let mut out = Vec::new();
    let (mut depth, mut quote, mut start, mut i) = (0i32, 0u8, 0usize, 0usize);
    while i < b.len() {
        let c = b[i];
        if quote != 0 {
            if c == b'\\' {
                i += 1;
            } else if c == quote {
                quote = 0;
            }
        } else if c == b'"' || c == b'\'' {
            quote = c;
        } else if c == b'(' || c == b'{' || c == b'[' {
            depth += 1;
        } else if c == b')' || c == b'}' || c == b']' {
            depth -= 1;
        } else if c == sep && depth <= 0 {
            out.push(&s[start..i]);
            start = i + 1;
        }
        i += 1;
    }
    out.push(&s[start..]);
    out
}

/// Find the index of the `}` matching the `{` at `open`, skipping strings.
fn matching_brace(b: &[u8], open: usize) -> Option<usize> {
    let (mut depth, mut quote, mut i) = (0i32, 0u8, open);
    while i < b.len() {
        let c = b[i];
        if quote != 0 {
            if c == b'\\' {
                i += 1;
            } else if c == quote {
                quote = 0;
            }
        } else if c == b'"' || c == b'\'' {
            quote = c;
        } else if c == b'{' {
            depth += 1;
        } else if c == b'}' {
            depth -= 1;
            if depth == 0 {
                return Some(i);
            }
        }
        i += 1;
    }
    None
}

/// Sanitise a whole stylesheet (contents of a `<style>` element).
pub fn sanitize_stylesheet(input: &str, remote: &mut bool) -> String {
    let src = strip_comments(input);
    let mut out = String::with_capacity(src.len());
    rules(&src, remote, &mut out, 0);
    out
}

fn rules(src: &str, remote: &mut bool, out: &mut String, depth: u32) {
    if depth > 8 {
        return;
    }
    let b = src.as_bytes();
    let mut i = 0;
    while i < b.len() {
        while i < b.len() && (b[i].is_ascii_whitespace() || b[i] == b';') {
            i += 1;
        }
        if i >= b.len() {
            break;
        }
        // Prelude runs to the first `{`, or `;` for statement at-rules.
        let rel_brace = src[i..].find('{');
        let rel_semi = src[i..].find(';');
        let is_at = b[i] == b'@';
        if let Some(semi) = rel_semi
            && is_at
            && rel_brace.is_none_or(|bp| semi < bp)
        {
            // @import / @charset / @namespace: dropped.
            if normalize(&src[i..i + semi]).starts_with("@import") {
                *remote = true;
            }
            i += semi + 1;
            continue;
        }
        let Some(rb) = rel_brace else { break };
        let open = i + rb;
        let prelude = src[i..open].trim();
        let Some(close) = matching_brace(b, open) else { break };
        let inner = &src[open + 1..close];
        i = close + 1;
        if prelude.contains(['<', '}', '\\']) || prelude.is_empty() {
            continue;
        }
        if is_at {
            let name: String = prelude[1..]
                .chars()
                .take_while(|c| c.is_ascii_alphanumeric() || *c == '-')
                .collect::<String>()
                .to_ascii_lowercase();
            match name.as_str() {
                "media" | "supports" | "keyframes" | "-webkit-keyframes" | "-moz-keyframes" => {
                    let mut nested = String::new();
                    rules(inner, remote, &mut nested, depth + 1);
                    out.push_str(prelude);
                    out.push('{');
                    out.push_str(&nested);
                    out.push('}');
                }
                "font-face" | "page" => {
                    let decls = sanitize_declarations(inner, remote);
                    out.push_str(prelude);
                    out.push('{');
                    out.push_str(&decls);
                    out.push('}');
                }
                _ => {} // @document, @layer, unknown: dropped
            }
        } else {
            let decls = sanitize_declarations(inner, remote);
            out.push_str(prelude);
            out.push('{');
            out.push_str(&decls);
            out.push('}');
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn decl(s: &str) -> (String, bool) {
        let mut r = false;
        (sanitize_declarations(s, &mut r), r)
    }

    #[test]
    fn keeps_plain_declarations() {
        assert_eq!(decl("color: red; font-weight:bold").0, "color:red;font-weight:bold");
        assert_eq!(decl("font-family: \"Segoe UI\", Arial;").0, "font-family:\"Segoe UI\", Arial");
    }

    #[test]
    fn drops_dangerous() {
        assert_eq!(decl("width: expression(alert(1))").0, "");
        assert_eq!(decl("width: ex/**/pression(alert(1))").0, "");
        assert_eq!(decl("background:url(javascript:alert(1))").0, "");
        assert_eq!(decl("behavior: url(x.htc)").0, "");
        assert_eq!(decl("-moz-binding: url(x.xml#xss)").0, "");
        assert_eq!(decl("position: fixed; top:0").0, "top:0");
        assert_eq!(decl("position: FIXED").0, "");
        assert_eq!(decl("background: u\\72l(http://x)").0, "");
        assert_eq!(decl("width: \\65 xpression(alert(1))").0, "");
    }

    #[test]
    fn remote_urls_flagged() {
        let (s, r) = decl("background: #fff url('https://t.example/x.png') no-repeat; color: blue");
        assert_eq!(s, "color:blue");
        assert!(r);
        let (s, r) = decl("background-image: url(data:image/png;base64,AAAA)");
        assert_eq!(s, "background-image:url(data:image/png;base64,AAAA)");
        assert!(!r);
        let (_, r) = decl("background: image-set(\"https://x/a.png\" 1x)");
        assert!(r);
    }

    #[test]
    fn stylesheet() {
        let mut r = false;
        let s = sanitize_stylesheet(
            "@import url(https://evil/x.css); body{margin:0} .h{background:url(https://x/y.png);color:red;position:fixed} \
             @media (max-width:600px){.w{width:100% !important}} @font-face{font-family:X;src:url(https://f/x.woff)} \
             @document url-prefix(){a{color:red}} /* c */ p{color:blue}",
            &mut r,
        );
        assert!(r);
        assert_eq!(
            s,
            "body{margin:0}.h{color:red}@media (max-width:600px){.w{width:100% !important}}@font-face{font-family:X}p{color:blue}"
        );
    }

    #[test]
    fn unbalanced_is_safe() {
        let mut r = false;
        assert_eq!(sanitize_stylesheet("a{color:red", &mut r), "");
        assert_eq!(sanitize_stylesheet("}}}a{color:red}", &mut r), "");
    }
}
