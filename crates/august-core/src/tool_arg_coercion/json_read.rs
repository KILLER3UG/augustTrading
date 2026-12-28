//! `JSON.parse`.

use super::js_value::JsValue;

/// Deeper JSON is refused, so that it cannot overflow the stack.
const MAX_JSON_DEPTH: usize = 1024;

struct JsonParser<'a> {
    text: &'a str,
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> JsonParser<'a> {
    fn new(text: &'a str) -> Self {
        Self {
            text,
            bytes: text.as_bytes(),
            pos: 0,
        }
    }

    fn peek(&self) -> Option<u8> {
        self.bytes.get(self.pos).copied()
    }

    fn bump(&mut self) -> Option<u8> {
        let byte = self.peek()?;
        self.pos += 1;
        Some(byte)
    }

    /// JSON.parse whitespace is only space, tab, LF and CR.
    fn skip_ws(&mut self) {
        while matches!(self.peek(), Some(b' ' | b'\t' | b'\n' | b'\r')) {
            self.pos += 1;
        }
    }

    fn expect_literal(&mut self, literal: &str) -> Option<()> {
        if self.text[self.pos..].starts_with(literal) {
            self.pos += literal.len();
            Some(())
        } else {
            None
        }
    }

    fn parse_value(&mut self, depth: usize) -> Option<JsValue> {
        if depth > MAX_JSON_DEPTH {
            return None;
        }
        match self.peek()? {
            b'n' => {
                self.expect_literal("null")?;
                Some(JsValue::Null)
            }
            b't' => {
                self.expect_literal("true")?;
                Some(JsValue::Bool(true))
            }
            b'f' => {
                self.expect_literal("false")?;
                Some(JsValue::Bool(false))
            }
            b'"' => self.parse_string().map(JsValue::String),
            b'[' => self.parse_array(depth),
            b'{' => self.parse_object(depth),
            b'-' | b'0'..=b'9' => self.parse_number().map(JsValue::Number),
            _ => None,
        }
    }

    fn parse_string(&mut self) -> Option<String> {
        if self.bump()? != b'"' {
            return None;
        }
        let mut out = String::new();
        loop {
            match self.peek()? {
                b'"' => {
                    self.pos += 1;
                    return Some(out);
                }
                b'\\' => {
                    self.pos += 1;
                    match self.bump()? {
                        b'"' => out.push('"'),
                        b'\\' => out.push('\\'),
                        b'/' => out.push('/'),
                        b'b' => out.push('\u{8}'),
                        b'f' => out.push('\u{c}'),
                        b'n' => out.push('\n'),
                        b'r' => out.push('\r'),
                        b't' => out.push('\t'),
                        b'u' => {
                            let unit = self.parse_hex4()?;
                            if (0xD800..=0xDBFF).contains(&unit) {
                                // A high surrogate: pair it with a following
                                // \uDC00-\uDFFF escape when there is one.
                                let save = self.pos;
                                if self.peek() == Some(b'\\') {
                                    self.pos += 1;
                                    if self.peek() == Some(b'u') {
                                        self.pos += 1;
                                        if let Some(low) = self.parse_hex4() {
                                            if (0xDC00..=0xDFFF).contains(&low) {
                                                let combined = 0x10000
                                                    + (((unit - 0xD800) as u32) << 10)
                                                    + (low - 0xDC00) as u32;
                                                out.push(
                                                    char::from_u32(combined)
                                                        .unwrap_or('\u{FFFD}'),
                                                );
                                                continue;
                                            }
                                        }
                                    }
                                }
                                self.pos = save;
                                // JS keeps the lone half; a Rust String cannot.
                                out.push('\u{FFFD}');
                            } else if (0xDC00..=0xDFFF).contains(&unit) {
                                out.push('\u{FFFD}');
                            } else {
                                out.push(char::from_u32(unit as u32).unwrap_or('\u{FFFD}'));
                            }
                        }
                        _ => return None,
                    }
                }
                byte if byte < 0x20 => return None,
                _ => {
                    let ch = self.text[self.pos..].chars().next()?;
                    out.push(ch);
                    self.pos += ch.len_utf8();
                }
            }
        }
    }

    fn parse_hex4(&mut self) -> Option<u16> {
        let mut value: u16 = 0;
        for _ in 0..4 {
            let digit = (self.bump()? as char).to_digit(16)? as u16;
            value = value * 16 + digit;
        }
        Some(value)
    }

    fn parse_number(&mut self) -> Option<f64> {
        let start = self.pos;
        if self.peek() == Some(b'-') {
            self.pos += 1;
        }
        match self.peek()? {
            b'0' => self.pos += 1,
            b'1'..=b'9' => {
                while matches!(self.peek(), Some(b'0'..=b'9')) {
                    self.pos += 1;
                }
            }
            _ => return None,
        }
        if self.peek() == Some(b'.') {
            self.pos += 1;
            if !matches!(self.peek(), Some(b'0'..=b'9')) {
                return None;
            }
            while matches!(self.peek(), Some(b'0'..=b'9')) {
                self.pos += 1;
            }
        }
        if matches!(self.peek(), Some(b'e' | b'E')) {
            self.pos += 1;
            if matches!(self.peek(), Some(b'+' | b'-')) {
                self.pos += 1;
            }
            if !matches!(self.peek(), Some(b'0'..=b'9')) {
                return None;
            }
            while matches!(self.peek(), Some(b'0'..=b'9')) {
                self.pos += 1;
            }
        }
        Some(parse_js_numeric_literal(&self.text[start..self.pos]))
    }

    fn parse_array(&mut self, depth: usize) -> Option<JsValue> {
        self.pos += 1; // [
        let mut items = Vec::new();
        self.skip_ws();
        if self.peek() == Some(b']') {
            self.pos += 1;
            return Some(JsValue::Array(items));
        }
        loop {
            self.skip_ws();
            items.push(self.parse_value(depth + 1)?);
            self.skip_ws();
            match self.peek()? {
                b',' => self.pos += 1,
                b']' => {
                    self.pos += 1;
                    return Some(JsValue::Array(items));
                }
                _ => return None,
            }
        }
    }

    fn parse_object(&mut self, depth: usize) -> Option<JsValue> {
        self.pos += 1; // {
        let mut entries: Vec<(String, JsValue)> = Vec::new();
        self.skip_ws();
        if self.peek() == Some(b'}') {
            self.pos += 1;
            return Some(JsValue::Object(entries));
        }
        loop {
            self.skip_ws();
            if self.peek()? != b'"' {
                return None;
            }
            let key = self.parse_string()?;
            self.skip_ws();
            if self.bump()? != b':' {
                return None;
            }
            self.skip_ws();
            let value = self.parse_value(depth + 1)?;
            // JS assignment: the last value wins, the first position stays.
            if let Some(slot) = entries.iter_mut().find(|(k, _)| *k == key) {
                slot.1 = value;
            } else {
                entries.push((key, value));
            }
            self.skip_ws();
            match self.peek()? {
                b',' => self.pos += 1,
                b'}' => {
                    self.pos += 1;
                    return Some(JsValue::Object(entries));
                }
                _ => return None,
            }
        }
    }
}

/// `JSON.parse`: strict, the last of repeated keys wins, too large numbers become infinity, and
/// `-0` keeps its sign.
pub(super) fn parse_js_json(text: &str) -> Option<JsValue> {
    let mut parser = JsonParser::new(text);
    parser.skip_ws();
    let value = parser.parse_value(0)?;
    parser.skip_ws();
    if parser.pos == parser.bytes.len() {
        Some(value)
    } else {
        None
    }
}

/// The value of a checked number text, as `Number()` gives it.
pub(super) fn parse_js_numeric_literal(text: &str) -> f64 {
    match text.parse::<f64>() {
        Ok(value) => {
            if value == 0.0 && text.starts_with('-') {
                -0.0
            } else {
                value
            }
        }
        Err(_) => {
            // Overflow or underflow: decide from the literal itself.
            let negative = text.starts_with('-');
            let body = text.trim_start_matches(|c| c == '-' || c == '+');
            let mut mantissa = body;
            let mut exponent_negative = false;
            if let Some(index) = body.find(|c| c == 'e' || c == 'E') {
                mantissa = &body[..index];
                exponent_negative = body[index + 1..].trim_start().starts_with('-');
            }
            let nonzero = mantissa.chars().any(|c| matches!(c, '1'..='9'));
            let magnitude = if !nonzero || exponent_negative {
                0.0
            } else {
                f64::INFINITY
            };
            if negative {
                -magnitude
            } else {
                magnitude
            }
        }
    }
}
