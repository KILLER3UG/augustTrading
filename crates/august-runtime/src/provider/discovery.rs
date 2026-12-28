//! Asks a provider which models it has.

use super::request::{encode_uri_component, insert_header, is_google_gemini_base_url};
use super::*;

/// What model discovery resolved to.
#[derive(Debug, Clone)]
pub struct DiscoveryDetails {
    pub urls: Vec<String>,
    pub headers: HeaderMap,
}

/// The final answer of one discovery chain.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiscoveryResult {
    pub ok: bool,
    pub status: u16,
    pub body: String,
}

/// The addresses to try for a model list, with all models on one page. A refresh removes models
/// that are not in the list, so page one must not pass for the whole. Google sends 50 and Anthropic
/// 20 unless asked, and both allow 1000. Same rule as `src/utils/modelListRequest.ts`.
fn get_discovery_candidate_urls(base_url: &str, is_gemini: bool, api_key: &str) -> Vec<String> {
    if is_gemini {
        return vec![format!(
            "{}/models?key={}&pageSize=1000",
            base_url.trim_end_matches('/'),
            encode_uri_component(api_key)
        )];
    }
    let page = match reqwest::Url::parse(base_url) {
        Ok(url) if url.host_str() == Some("api.anthropic.com") => "?limit=1000",
        _ => "",
    };
    let mut urls = vec![format!("{base_url}/models{page}")];
    if let Some(without_v1) = base_url.strip_suffix("/v1") {
        if !without_v1.is_empty() {
            urls.push(format!("{without_v1}/models{page}"));
        }
    } else {
        urls.push(format!("{base_url}/v1/models{page}"));
    }
    if policy::is_local_base_url(base_url) {
        let root = base_url.strip_suffix("/v1").unwrap_or(base_url);
        urls.push(format!("{root}{OLLAMA_TAGS_PATH}"));
    }
    let mut seen = HashSet::new();
    urls.retain(|url| seen.insert(url.clone()));
    urls
}

/// The candidate URLs and headers for model discovery.
pub fn discover_provider_details(config: &ProviderConfig) -> Result<DiscoveryDetails, ProviderError> {
    let base_url = normalize_provider_url(&config.base_url)?;
    let api_key = config.api_key.trim().to_string();
    // Local model servers answer /models with no auth; remote providers
    // still require a key.
    if api_key.is_empty() && !policy::is_local_base_url(&config.base_url) {
        return Err(ProviderError::Config(
            "API key is required to discover models.".to_string(),
        ));
    }
    let is_gemini = config.api_format == "google" || is_google_gemini_base_url(&base_url);
    let is_anthropic = config.api_format == "messages" && !is_gemini;
    let urls = get_discovery_candidate_urls(&base_url, is_gemini, &api_key);
    let mut headers = HeaderMap::new();
    insert_header(&mut headers, "accept", "application/json");
    if is_anthropic {
        insert_header(&mut headers, "x-api-key", &api_key);
        insert_header(&mut headers, "anthropic-version", ANTHROPIC_API_VERSION);
    } else if !is_gemini && !api_key.is_empty() && api_key != "not-needed" {
        insert_header(&mut headers, "authorization", format!("Bearer {api_key}"));
    }
    Ok(DiscoveryDetails { urls, headers })
}

/// Try each discovery candidate URL in order. A 404 moves to the next
/// candidate; anything else (or success) ends the chain.
pub async fn send_discover_request(
    client: &GuardedClient,
    config: &ProviderConfig,
) -> Result<DiscoveryResult, ProviderError> {
    let details = discover_provider_details(config)?;
    let mut last = DiscoveryResult {
        ok: false,
        status: 0,
        body: String::new(),
    };
    let mut timed_out = false;

    for url in details.urls {
        let mut request = HttpRequest::get(&url);
        for (name, value) in &details.headers {
            request = request.header(name.clone(), value.clone());
        }
        let outcome = tokio::time::timeout(PROVIDER_DISCOVERY_TIMEOUT, async {
            let response = client.stream(request).await?;
            let ok = response.status().is_success();
            let status = response.status().as_u16();
            let body = response.text().await?;
            Ok::<_, NetError>((ok, status, body))
        })
        .await;
        match outcome {
            Err(_) => {
                timed_out = true;
                last = DiscoveryResult {
                    ok: false,
                    status: 0,
                    body: "This operation was aborted".to_string(),
                };
            }
            Ok(Err(error)) => {
                last = DiscoveryResult {
                    ok: false,
                    status: 0,
                    body: error.to_string(),
                };
            }
            Ok(Ok((ok, status, body))) => {
                last = DiscoveryResult { ok, status, body };
                if ok || status != 404 {
                    return Ok(last);
                }
            }
        }
    }
    if timed_out {
        return Err(ProviderError::Config(
            "Model discovery timed out — check the base URL.".to_string(),
        ));
    }
    Ok(last)
}
