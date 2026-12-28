//! Cleans up and checks a provider address.

use url::Url;

use super::host::{is_link_local_host, is_private_or_loopback_host, is_private_or_reserved_ip};

/// Endpoint paths removed from a base URL, because people paste the full one
/// (`…/v1/chat/completions`).
pub const PROVIDER_URL_PATH_SUFFIXES: [&str; 6] = [
    "/chat/completions",
    "/messages",
    "/responses",
    "/models",
    "/chat",
    "/completions",
];

fn parse_absolute(raw_url: &str) -> Option<Url> {
    Url::parse(raw_url.trim()).ok()
}

fn has_userinfo(parsed: &Url) -> bool {
    !parsed.username().is_empty() || parsed.password().is_some_and(|p| !p.is_empty())
}

/// Whether August may send requests to this URL: https, or http for a local address. No user name
/// or password in it, and never the cloud-metadata range. A query is allowed.
pub fn is_safe_provider_target_url(raw_url: &str) -> bool {
    let Some(parsed) = parse_absolute(raw_url) else {
        return false;
    };
    let hostname = parsed.host_str().unwrap_or("");
    if is_link_local_host(hostname) {
        return false;
    }
    let scheme = parsed.scheme();
    if scheme != "https" && !(scheme == "http" && is_private_or_loopback_host(hostname)) {
        return false;
    }
    if has_userinfo(&parsed) {
        return false;
    }
    true
}

/// Whether the URL is a model server on this computer or network, which needs no API key. An
/// unreadable URL is not.
pub fn is_local_base_url(base_url: &str) -> bool {
    match parse_absolute(base_url) {
        Some(parsed) => is_private_or_loopback_host(parsed.host_str().unwrap_or("")),
        None => false,
    }
}

/// Check and clean a base URL: the rules above, no query or fragment, and no endpoint path. The
/// errors are shown in Settings.
pub fn normalize_provider_url(raw_url: &str) -> Result<String, String> {
    let parsed = Url::parse(raw_url.trim()).map_err(|_| "Invalid URL".to_string())?;

    let hostname = parsed.host_str().unwrap_or("");
    // The cloud-metadata range first, and on its own message.
    if is_link_local_host(hostname) {
        return Err("Provider URLs cannot point at a link-local address (169.254.x.x). That range includes the cloud metadata service.".to_string());
    }
    let scheme = parsed.scheme();
    if scheme != "https" && !(scheme == "http" && is_private_or_loopback_host(hostname)) {
        return Err("Provider URLs must use HTTPS. HTTP is allowed only for localhost and private LAN addresses.".to_string());
    }
    if has_userinfo(&parsed)
        || parsed.query().is_some_and(|q| !q.is_empty())
        || parsed.fragment().is_some_and(|f| !f.is_empty())
    {
        return Err(
            "Provider URLs cannot include credentials, query parameters, or fragments."
                .to_string(),
        );
    }

    // Edit the path as text. `set_path` would encode its percent signs again.
    let serialized = parsed.to_string();
    let authority_end = match serialized.find("://") {
        Some(index) => {
            let after = &serialized[index + 3..];
            index + 3 + after.find('/').unwrap_or(after.len())
        }
        None => serialized.len(),
    };
    let mut path = serialized[authority_end..].to_string();
    path = path.trim_end_matches('/').to_string();
    for suffix in PROVIDER_URL_PATH_SUFFIXES {
        if path.ends_with(suffix) {
            path.truncate(path.len() - suffix.len());
            path = path.trim_end_matches('/').to_string();
            break;
        }
    }
    let mut out = format!("{}{}", &serialized[..authority_end], path);
    if out.ends_with('/') {
        out.pop();
    }
    Ok(out)
}

/// Look up the host and refuse it when any answer is a private address, so a public name cannot
/// point inward. `lookup` returns all addresses. `allow_loopback` is for the trader's own model
/// server, given as a literal address.
pub fn assert_safe_resolved_url<F>(
    raw_url: &str,
    allow_loopback: bool,
    mut lookup: F,
) -> Result<Vec<String>, String>
where
    F: FnMut(&str) -> Vec<String>,
{
    if !is_safe_provider_target_url(raw_url) {
        return Err("Blocked: the target URL failed the provider URL policy.".to_string());
    }
    let parsed = Url::parse(raw_url.trim())
        .map_err(|_| "Blocked: the target URL failed the provider URL policy.".to_string())?;
    let raw_host = parsed.host_str().unwrap_or("");
    let raw_host = raw_host.strip_prefix('[').unwrap_or(raw_host);
    let host = raw_host.strip_suffix(']').unwrap_or(raw_host).to_lowercase();

    if is_link_local_host(&host) {
        return Err("Blocked: the target is a link-local address. That range includes the cloud metadata service.".to_string());
    }
    if is_private_or_loopback_host(&host) {
        if !allow_loopback {
            return Err("Blocked: the target is a private or loopback address.".to_string());
        }
        return Ok(vec![host]);
    }

    let addresses: Vec<String> = lookup(&host)
        .into_iter()
        .filter(|address| !address.is_empty())
        .collect();
    if addresses.is_empty() {
        return Err(format!("Blocked: \"{host}\" did not resolve to any address."));
    }
    let refused: Vec<&str> = addresses
        .iter()
        .filter(|address| is_private_or_reserved_ip(address))
        .map(String::as_str)
        .collect();
    if !refused.is_empty() {
        return Err(format!(
            "Blocked: \"{host}\" resolves to a private or reserved address ({}).",
            refused.join(", ")
        ));
    }
    Ok(addresses)
}
