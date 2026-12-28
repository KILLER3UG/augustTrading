//! Which hosts a provider address may point to.

use once_cell::sync::Lazy;
use regex::Regex;

const LOCAL_HOSTS: [&str; 5] = ["localhost", "127.0.0.1", "[::1]", "::1", "0.0.0.0"];

static IPV4_LITERAL_RE: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"^([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})$").unwrap()
});

static IPV4_TAIL_RE: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"([0-9]{1,3}(?:\.[0-9]{1,3}){3})$").unwrap());

/// The numeric address in a hostname. An IPv6 address that contains an IPv4 one sets both, so
/// `::ffff:127.0.0.1` also gives `127.0.0.1`. A name sets neither.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct HostAddresses {
    pub ipv4: Option<String>,
    pub ipv6: Option<[u16; 8]>,
}

/// Expand an IPv6 literal to its eight hextets, or `None` when it is not one.
fn expand_ipv6(host: &str) -> Option<[u16; 8]> {
    let mut h = host.trim().to_lowercase();
    if let Some(rest) = h.strip_prefix('[') {
        h = rest.to_string();
    }
    if let Some(rest) = h.strip_suffix(']') {
        h = rest.to_string();
    }
    if !h.contains(':') {
        return None;
    }
    if let Some(zone) = h.find('%') {
        h.truncate(zone);
    }

    // An IPv4 ending becomes the last two groups. Cut it off before looking for `::`, which may
    // stand right before it.
    let mut tail: Vec<u16> = Vec::new();
    if let Some(m) = IPV4_TAIL_RE.find(&h) {
        let text = m.as_str().to_string();
        let start = m.start();
        let octets: Vec<u32> = text
            .split('.')
            .filter_map(|part| part.parse::<u32>().ok())
            .collect();
        if octets.len() != 4 || octets.iter().any(|n| *n > 255) {
            return None;
        }
        tail.push(((octets[0] << 8) | octets[1]) as u16);
        tail.push(((octets[2] << 8) | octets[3]) as u16);
        h.truncate(start);
        // The separator before the tail is not part of the gap: `::ffff:` is
        // `::` + `ffff`, not `::` + `ffff:`.
        if let Some(stripped) = h.strip_suffix(':') {
            if stripped.contains("::") {
                h = stripped.to_string();
            }
        }
    }

    let gap = h.find("::");
    let (head_text, rear_text) = match gap {
        Some(index) => (h[..index].to_string(), h[index + 2..].to_string()),
        None => (h.clone(), String::new()),
    };

    fn parse_hextets(text: &str) -> Option<Vec<u16>> {
        let mut out = Vec::new();
        for part in text.split(':') {
            if part.is_empty() {
                continue;
            }
            if part.len() > 4 || !part.bytes().all(|b| b.is_ascii_hexdigit()) {
                return None;
            }
            out.push(u16::from_str_radix(part, 16).ok()?);
        }
        Some(out)
    }

    let head = parse_hextets(&head_text)?;
    let rear = parse_hextets(&rear_text)?;

    match gap {
        None => {
            if head.len() + tail.len() != 8 {
                return None;
            }
            let mut words = head;
            words.extend(tail);
            words.try_into().ok()
        }
        Some(_) => {
            let fill = 8i32 - head.len() as i32 - rear.len() as i32 - tail.len() as i32;
            if fill < 0 {
                return None;
            }
            let mut words = head;
            words.extend(std::iter::repeat_n(0u16, fill as usize));
            words.extend(rear);
            words.extend(tail);
            words.try_into().ok()
        }
    }
}

/// The IPv4 address an IPv6 literal carries, or `None` when it carries none.
fn ipv4_from_ipv6(words: &[u16; 8]) -> Option<String> {
    let mapped = words[..5].iter().all(|w| *w == 0) && words[5] == 0xffff;
    let compatible = words[..6].iter().all(|w| *w == 0);
    if !mapped && !compatible {
        return None;
    }
    Some(format!(
        "{}.{}.{}.{}",
        words[6] >> 8,
        words[6] & 255,
        words[7] >> 8,
        words[7] & 255
    ))
}

/// The canonical numeric forms of a URL hostname.
pub fn host_addresses(hostname: &str) -> HostAddresses {
    let mut bare = hostname.trim().to_lowercase();
    if let Some(rest) = bare.strip_prefix('[') {
        bare = rest.to_string();
    }
    if let Some(rest) = bare.strip_suffix(']') {
        bare = rest.to_string();
    }
    if bare.is_empty() {
        return HostAddresses::default();
    }
    if let Some(caps) = IPV4_LITERAL_RE.captures(&bare) {
        let octets: Vec<u32> = (1..=4)
            .map(|i| caps[i].parse::<u32>().unwrap_or(0))
            .collect();
        if octets.iter().any(|n| *n > 255) {
            return HostAddresses::default();
        }
        return HostAddresses {
            ipv4: Some(format!(
                "{}.{}.{}.{}",
                octets[0], octets[1], octets[2], octets[3]
            )),
            ipv6: None,
        };
    }
    match expand_ipv6(&bare) {
        Some(words) => HostAddresses {
            ipv4: ipv4_from_ipv6(&words),
            ipv6: Some(words),
        },
        None => HostAddresses::default(),
    }
}

fn octets(ipv4: &str) -> [u32; 4] {
    let mut out = [0u32; 4];
    for (index, part) in ipv4.split('.').take(4).enumerate() {
        out[index] = part.parse().unwrap_or(0);
    }
    out
}

fn is_loopback_ip(ipv4: &str) -> bool {
    octets(ipv4)[0] == 127
}

fn is_private_ip(ipv4: &str) -> bool {
    let o = octets(ipv4);
    o[0] == 10
        || (o[0] == 192 && o[1] == 168)
        || (o[0] == 172 && (16..=31).contains(&o[1]))
}

fn is_link_local_ip(ipv4: &str) -> bool {
    let o = octets(ipv4);
    o[0] == 169 && o[1] == 254
}

fn is_ipv6_link_local(words: &[u16; 8]) -> bool {
    (words[0] & 0xffc0) == 0xfe80
}

fn is_ipv6_loopback(words: &[u16; 8]) -> bool {
    words[..7].iter().all(|w| *w == 0) && words[7] == 1
}

/// The cloud-metadata range (169.254.0.0/16, fe80::/10), refused outright.
pub fn is_link_local_host(hostname: &str) -> bool {
    let addresses = host_addresses(hostname);
    if let Some(ipv4) = addresses.ipv4 {
        return is_link_local_ip(&ipv4);
    }
    if let Some(ipv6) = addresses.ipv6 {
        return is_ipv6_link_local(&ipv6);
    }
    false
}

/// Loopback / RFC1918 host test. Link-local is deliberately NOT included.
pub fn is_private_or_loopback_host(hostname: &str) -> bool {
    let host = hostname.to_lowercase();
    if host.is_empty() {
        return false;
    }
    if LOCAL_HOSTS.contains(&host.as_str()) {
        return true;
    }
    let addresses = host_addresses(&host);
    if let Some(ipv4) = addresses.ipv4.as_deref() {
        if is_loopback_ip(ipv4) || is_private_ip(ipv4) {
            return true;
        }
    }
    if let Some(ipv6) = addresses.ipv6 {
        if is_ipv6_loopback(&ipv6) {
            return true;
        }
    }
    false
}

/// Plain HTTP is allowed only for hosts passing [`is_private_or_loopback_host`].
pub fn http_allowed_for_host(hostname: &str) -> bool {
    is_private_or_loopback_host(hostname)
}

/// Is a RESOLVED address private, loopback, link-local or otherwise reserved?
pub fn is_private_or_reserved_ip(ip: &str) -> bool {
    let addresses = host_addresses(ip);
    if let Some(ipv4) = addresses.ipv4 {
        let o = octets(&ipv4);
        let (a, b) = (o[0], o[1]);
        if a == 0 {
            return true; // 0.0.0.0/8 "this network"
        }
        if a == 10 {
            return true; // RFC1918
        }
        if a == 100 && (64..=127).contains(&b) {
            return true; // 100.64/10 CGNAT
        }
        if a == 127 {
            return true; // loopback
        }
        if a == 169 && b == 254 {
            return true; // link-local + cloud metadata
        }
        if a == 172 && (16..=31).contains(&b) {
            return true; // RFC1918
        }
        if a == 192 && b == 168 {
            return true; // RFC1918
        }
        if a == 198 && (b == 18 || b == 19) {
            return true; // benchmarking
        }
        if a >= 224 {
            return true; // multicast, reserved, broadcast
        }
        return false;
    }
    if let Some(ipv6) = addresses.ipv6 {
        if ipv6.iter().all(|w| *w == 0) {
            return true; // ::
        }
        if is_ipv6_loopback(&ipv6) {
            return true; // ::1
        }
        if let Some(mapped) = ipv4_from_ipv6(&ipv6) {
            return is_private_or_reserved_ip(&mapped); // ::ffff:a.b.c.d, ::a.b.c.d
        }
        if (ipv6[0] & 0xfe00) == 0xfc00 {
            return true; // fc00::/7 unique local
        }
        if (ipv6[0] & 0xffc0) == 0xfe80 {
            return true; // fe80::/10 link-local
        }
        if (ipv6[0] & 0xff00) == 0xff00 {
            return true; // ff00::/8 multicast
        }
        return false;
    }
    false
}
