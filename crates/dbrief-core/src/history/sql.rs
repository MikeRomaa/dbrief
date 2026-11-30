//! SQL text helpers for history: a fingerprint for finding runs of the same statement, password
//! masking, and truncation. Both dialects share one small scanner that knows strings, quoted names,
//! comments and dollar-quoted bodies.

use std::ops::Range;

use super::SQL_LIMIT;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Tok {
    Space,
    Comment,
    /// A string literal: `'…'`, `E'…'` or a dollar-quoted body.
    Str,
    /// A quoted name: `"…"`.
    Quoted,
    Word,
    Punct,
}

fn is_word_start(c: char) -> bool {
    c.is_alphanumeric() || c == '_'
}

fn is_word(c: char) -> bool {
    c.is_alphanumeric() || c == '_' || c == '$'
}

/// The dollar-quote tag starting at `at` (`$$` or `$tag$`), if there is one.
fn dollar_tag(sql: &str, at: usize) -> Option<&str> {
    let rest = &sql[at + 1..];
    let end = rest.find('$')?;
    let tag = &rest[..end];
    let valid = tag
        .chars()
        .next()
        .is_none_or(|c| c.is_alphabetic() || c == '_')
        && tag.chars().all(|c| c.is_alphanumeric() || c == '_');
    valid.then(|| &sql[at..at + end + 2])
}

/// End of a quoted run starting after the opening `quote` at `from`: a doubled quote stays inside,
/// and with `backslash` a backslash escapes the next character. Unterminated runs end at the text's
/// end.
fn quoted_end(sql: &str, from: usize, quote: char, backslash: bool) -> usize {
    let mut chars = sql[from..].char_indices().peekable();
    while let Some((i, c)) = chars.next() {
        if backslash && c == '\\' {
            chars.next();
        } else if c == quote {
            if chars.peek().is_some_and(|&(_, next)| next == quote) {
                chars.next();
            } else {
                return from + i + c.len_utf8();
            }
        }
    }
    sql.len()
}

fn tokens(sql: &str) -> Vec<(Tok, Range<usize>)> {
    let mut out = Vec::new();
    let mut at = 0;
    while let Some(c) = sql[at..].chars().next() {
        let rest = &sql[at..];
        let (tok, end) = if c.is_whitespace() {
            let len = rest
                .find(|c: char| !c.is_whitespace())
                .unwrap_or(rest.len());
            (Tok::Space, at + len)
        } else if rest.starts_with("--") {
            (Tok::Comment, rest.find('\n').map_or(sql.len(), |i| at + i))
        } else if rest.starts_with("/*") {
            // PostgreSQL block comments nest.
            let mut depth = 0;
            let mut i = 0;
            let bytes = rest.as_bytes();
            let mut end = sql.len();
            while i < bytes.len() {
                if bytes[i..].starts_with(b"/*") {
                    depth += 1;
                    i += 2;
                } else if bytes[i..].starts_with(b"*/") {
                    depth -= 1;
                    i += 2;
                    if depth == 0 {
                        end = at + i;
                        break;
                    }
                } else {
                    i += 1;
                }
            }
            (Tok::Comment, end)
        } else if c == '\'' {
            (Tok::Str, quoted_end(sql, at + 1, '\'', false))
        } else if (c == 'e' || c == 'E') && rest[1..].starts_with('\'') {
            (Tok::Str, quoted_end(sql, at + 2, '\'', true))
        } else if c == '"' {
            (Tok::Quoted, quoted_end(sql, at + 1, '"', false))
        } else if let Some(tag) = (c == '$').then(|| dollar_tag(sql, at)).flatten() {
            let body = at + tag.len();
            let end = sql[body..]
                .find(tag)
                .map_or(sql.len(), |i| body + i + tag.len());
            (Tok::Str, end)
        } else if is_word_start(c) {
            let len = rest.find(|c: char| !is_word(c)).unwrap_or(rest.len());
            (Tok::Word, at + len)
        } else {
            (Tok::Punct, at + c.len_utf8())
        };
        out.push((tok, at..end));
        at = end;
    }
    out
}

/// A stable 64-bit FNV-1a hash of the statement with comments removed, whitespace collapsed outside
/// strings and quoted names, and trailing semicolons dropped. Equal statements written differently
/// that way get the same fingerprint.
pub fn fingerprint(sql: &str) -> i64 {
    let mut normal = String::with_capacity(sql.len());
    for (tok, range) in tokens(sql) {
        match tok {
            Tok::Space | Tok::Comment => {
                if !normal.is_empty() && !normal.ends_with(' ') {
                    normal.push(' ');
                }
            }
            _ => normal.push_str(&sql[range]),
        }
    }
    let normal = normal.trim_end_matches([' ', ';']);

    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in normal.bytes() {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash as i64
}

/// Replaces the password string in `CREATE` / `ALTER` `ROLE` / `USER` statements with `'••••••'`.
/// Returns the text and whether anything was masked.
pub fn mask_passwords(sql: &str) -> (String, bool) {
    let significant: Vec<_> = tokens(sql)
        .into_iter()
        .filter(|(tok, _)| !matches!(tok, Tok::Space | Tok::Comment))
        .collect();
    let word = |i: usize| {
        significant
            .get(i)
            .filter(|(tok, _)| *tok == Tok::Word)
            .map(|(_, r)| sql[r.clone()].to_ascii_lowercase())
    };

    let is_role_statement = matches!(word(0).as_deref(), Some("create" | "alter"))
        && matches!(word(1).as_deref(), Some("role" | "user"));
    if !is_role_statement {
        return (sql.to_owned(), false);
    }

    let mut masked = String::with_capacity(sql.len());
    let mut copied = 0;
    for (i, pair) in significant.windows(2).enumerate() {
        let [(_, _), (next_tok, next)] = pair else {
            continue;
        };
        if word(i).as_deref() == Some("password") && *next_tok == Tok::Str {
            masked.push_str(&sql[copied..next.start]);
            masked.push_str("'••••••'");
            copied = next.end;
        }
    }

    if copied == 0 {
        return (sql.to_owned(), false);
    }
    masked.push_str(&sql[copied..]);
    (masked, true)
}

/// The first [`SQL_LIMIT`] bytes (at a character boundary), and whether anything was cut.
pub fn truncate(sql: &str) -> (&str, bool) {
    if sql.len() <= SQL_LIMIT {
        return (sql, false);
    }
    let mut end = SQL_LIMIT;
    while !sql.is_char_boundary(end) {
        end -= 1;
    }
    (&sql[..end], true)
}
