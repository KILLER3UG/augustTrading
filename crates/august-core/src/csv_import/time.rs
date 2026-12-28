//! Reads the timestamps of the exports. A time without a zone is UTC.

use crate::js::iso_from_epoch_ms;

/// Days from 1970-01-01 to a date.
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// Whether the text ends in `Z`, `+hh:mm` or `+hhmm`.
fn has_zone(text: &str) -> bool {
    let is_digits = |s: &str, len: usize| s.len() == len && s.bytes().all(|b| b.is_ascii_digit());
    let is_offset = |zone: &str| match zone.split_once(':') {
        Some((hours, minutes)) => is_digits(hours, 2) && is_digits(minutes, 2),
        None => is_digits(zone, 4),
    };
    text.ends_with(['Z', 'z'])
        || text.rfind(['+', '-']).is_some_and(|sign| is_offset(&text[sign + 1..]))
}

fn fraction_ms(frac: &str) -> i64 {
    let digits: String = frac.chars().filter(|c| c.is_ascii_digit()).take(3).collect();
    let padded = format!("{:0<3}", digits);
    padded.parse::<i64>().unwrap_or(0)
}

fn parse_iso_ms(input: &str) -> Option<i64> {
    let text = input.trim();
    let (body, offset_minutes) = if let Some(body) = text
        .strip_suffix('Z')
        .or_else(|| text.strip_suffix('z'))
    {
        (body, 0i64)
    } else {
        let bytes = text.as_bytes();
        let zone_at = (10..bytes.len())
            .rev()
            .find(|&i| bytes[i] == b'+' || bytes[i] == b'-');
        match zone_at {
            Some(at) => {
                let sign = if bytes[at] == b'+' { 1 } else { -1 };
                let zone = &text[at + 1..];
                let (h, m) = if let Some((h, m)) = zone.split_once(':') {
                    (h.parse::<i64>().ok()?, m.parse::<i64>().ok()?)
                } else if zone.len() == 4 {
                    (zone[..2].parse::<i64>().ok()?, zone[2..].parse::<i64>().ok()?)
                } else if zone.len() == 2 {
                    (zone.parse::<i64>().ok()?, 0)
                } else {
                    return None;
                };
                (&text[..at], sign * (h * 60 + m))
            }
            None => (text, 0),
        }
    };
    let (date_part, time_part) = body.split_once('T').or_else(|| body.split_once(' ')).unwrap_or((body, ""));
    let mut date = date_part.split('-');
    let year: i64 = date.next()?.parse().ok()?;
    let month: i64 = date.next()?.parse().ok()?;
    let day: i64 = date.next()?.parse().ok()?;
    if date.next().is_some() {
        return None;
    }
    let (mut hour, mut minute, mut second, mut milli) = (0i64, 0i64, 0i64, 0i64);
    if !time_part.is_empty() {
        let mut time = time_part.trim_end_matches(['Z', 'z']).split(':');
        hour = time.next()?.parse().ok()?;
        if let Some(v) = time.next() {
            minute = v.parse().ok()?;
        }
        if let Some(v) = time.next() {
            let (secs, frac) = v.split_once('.').unwrap_or((v, "0"));
            second = secs.parse().ok()?;
            milli = fraction_ms(frac);
        }
        if time.next().is_some() {
            return None;
        }
    }
    let days = days_from_civil(year, month, day);
    Some(
        days * 86_400_000 + (hour * 3_600 + minute * 60 + second) * 1_000 + milli
            - offset_minutes * 60_000,
    )
}

/// `Date.parse` for ISO-like dates. Local formats such as `11/03/2026` are not supported here,
/// unlike in the TypeScript.
pub(super) fn parse_timestamp(raw: &str) -> Option<String> {
    let text = raw.trim();
    if text.is_empty() {
        return None;
    }
    if (10..=13).contains(&text.len()) && text.bytes().all(|b| b.is_ascii_digit()) {
        let value: f64 = text.parse().ok()?;
        let ms = if text.len() == 13 { value } else { value * 1000.0 };
        if !ms.is_finite() {
            return None;
        }
        return Some(iso_from_epoch_ms(ms.trunc()));
    }
    let with_t = if text.contains('T') {
        text.to_string()
    } else {
        text.replacen(' ', "T", 1)
    };
    let zoned = if has_zone(&with_t) { with_t } else { format!("{with_t}Z") };
    parse_iso_ms(&zoned)
        .or_else(|| parse_iso_ms(text))
        .map(|ms| iso_from_epoch_ms(ms as f64))
}
