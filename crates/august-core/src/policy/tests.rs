use serde_json::{Map, Value};
use serde_json::json;

use super::claude::{
    anthropic_cached_system, anthropic_should_send_thinking, anthropic_thinking_fields,
    apply_anthropic_cache_policy, claude_model_traits, claude_thinking_budget_tokens,
    drop_unsupported_claude_params, AnthropicThinkingFields, AnthropicThinkingInput,
    ClaudeModelTraits, ClaudeThinking,
};
use super::gemini::{gemini_thinking_budget, gemini_thinking_params};
use super::host::{
    host_addresses, http_allowed_for_host, is_link_local_host, is_private_or_loopback_host,
    is_private_or_reserved_ip,
};
use super::provider_url::{
    assert_safe_resolved_url, is_local_base_url, is_safe_provider_target_url,
    normalize_provider_url,
};
use super::reasoning::{
    classify_reasoning_gateway, extract_reasoning_fields, extract_reasoning_payload,
    merge_reasoning_parts, request_reasoning_side_channel, split_chat_content_payload,
    ChatContentPayload, ReasoningGateway,
};
use super::temperature::{effective_temperature, TemperatureInput};

// ── SSRF / loopback cases from tests/waveBStateAndSecurity.test.ts ──────

#[test]
fn private_or_reserved_ip_classifies_ipv4_ipv6_and_mapped() {
    for ip in [
        "127.0.0.1",
        "10.0.0.5",
        "172.16.0.1",
        "192.168.1.1",
        "169.254.169.254",
        "0.0.0.0",
        "100.64.0.1",
        "::1",
        "::",
        "fc00::1",
        "fe80::1",
        "::ffff:127.0.0.1",
        "::ffff:7f00:1",
    ] {
        assert!(is_private_or_reserved_ip(ip), "{ip} must classify private/reserved");
    }
    for ip in ["1.1.1.1", "8.8.8.8", "2606:4700:4700::1111"] {
        assert!(!is_private_or_reserved_ip(ip), "{ip} must classify public");
    }
}

#[test]
fn private_or_reserved_ip_covers_cgnat_and_benchmarking() {
    // tests/waveC1DataAndSafety.test.ts refuses 100.64.0.1 and 198.18.0.1.
    for ip in [
        "100.64.0.1",
        "100.127.255.255",
        "198.18.0.1",
        "198.19.255.255",
        "224.0.0.1",
        "255.255.255.255",
    ] {
        assert!(is_private_or_reserved_ip(ip), "{ip} must classify reserved");
    }
    for ip in [
        "100.63.0.1",
        "100.128.0.1",
        "198.17.0.1",
        "198.20.0.1",
    ] {
        assert!(!is_private_or_reserved_ip(ip), "{ip} must classify public");
    }
}

fn lookup(host: &str) -> Vec<String> {
    match host {
        "evil.example" => vec!["127.0.0.1".to_string()],
        "meta.example" => vec!["169.254.169.254".to_string()],
        "mixed.example" => vec!["1.1.1.1".to_string(), "10.0.0.1".to_string()],
        "empty.example" => vec![],
        _ => vec!["93.184.216.34".to_string()],
    }
}

#[test]
fn resolved_url_rejects_inward_answers_and_preserves_local_servers() {
    // A NAME resolving inward is refused even when loopback is allowed.
    assert!(assert_safe_resolved_url("https://evil.example/v1", true, lookup).is_err());
    assert!(assert_safe_resolved_url("https://meta.example/v1", false, lookup).is_err());
    assert!(assert_safe_resolved_url("https://mixed.example/v1", false, lookup).is_err());
    assert!(assert_safe_resolved_url("https://empty.example/v1", false, lookup).is_err());
    assert!(assert_safe_resolved_url("https://good.example/v1", false, lookup).is_ok());

    // LM Studio / Ollama on literal loopback keeps working.
    assert!(assert_safe_resolved_url("http://127.0.0.1:1234/v1", true, lookup).is_ok());
    assert!(assert_safe_resolved_url("http://localhost:11434/v1", true, lookup).is_ok());
    // …and is still refused when the caller does not permit it.
    assert!(assert_safe_resolved_url("http://127.0.0.1:1234/v1", false, lookup).is_err());
    assert!(assert_safe_resolved_url("http://localhost:11434/v1", false, lookup).is_err());
}

#[test]
fn resolved_url_reports_the_js_error_strings() {
    let error = assert_safe_resolved_url("https://mixed.example/v1", false, lookup).unwrap_err();
    assert_eq!(
        error,
        "Blocked: \"mixed.example\" resolves to a private or reserved address (10.0.0.1)."
    );
    let error = assert_safe_resolved_url("https://empty.example/v1", false, lookup).unwrap_err();
    assert_eq!(error, "Blocked: \"empty.example\" did not resolve to any address.");
    let error = assert_safe_resolved_url("http://127.0.0.1:1/v1", false, lookup).unwrap_err();
    assert_eq!(error, "Blocked: the target is a private or loopback address.");
}

// ── Host classification ────────────────────────────────────────────────

#[test]
fn host_addresses_canonicalizes_brackets_and_mapped_forms() {
    assert_eq!(host_addresses("127.0.0.1").ipv4.as_deref(), Some("127.0.0.1"));
    assert_eq!(host_addresses("127.0.0.1").ipv6, None);
    assert_eq!(
        host_addresses("::ffff:127.0.0.1").ipv4.as_deref(),
        Some("127.0.0.1")
    );
    assert_eq!(
        host_addresses("::ffff:7f00:1").ipv4.as_deref(),
        Some("127.0.0.1")
    );
    assert_eq!(
        host_addresses("[::1]").ipv6,
        Some([0, 0, 0, 0, 0, 0, 0, 1])
    );
    assert_eq!(host_addresses("999.1.1.1").ipv4, None);
    assert_eq!(host_addresses("999.1.1.1").ipv6, None);
    let name = host_addresses("example.com");
    assert_eq!(name.ipv4, None);
    assert_eq!(name.ipv6, None);
}

#[test]
fn link_local_is_metadata_but_not_private_lan() {
    assert!(is_link_local_host("169.254.169.254"));
    assert!(is_link_local_host("::ffff:169.254.169.254"));
    assert!(is_link_local_host("fe80::1"));
    assert!(!is_link_local_host("127.0.0.1"));
    assert!(!is_link_local_host("192.168.1.1"));

    assert!(!is_private_or_loopback_host("169.254.169.254"));
    assert!(!is_private_or_loopback_host("fe80::1"));
    assert!(!http_allowed_for_host("169.254.169.254"));
}

#[test]
fn private_or_loopback_covers_named_loopback_and_rfc1918() {
    for host in [
        "localhost",
        "127.0.0.1",
        "127.0.0.5",
        "[::1]",
        "::1",
        "0.0.0.0",
        "10.1.2.3",
        "192.168.0.10",
        "172.20.0.1",
        "::ffff:127.0.0.1",
    ] {
        assert!(is_private_or_loopback_host(host), "{host} must be private/loopback");
        assert!(http_allowed_for_host(host), "{host} must allow http");
    }
    for host in ["8.8.8.8", "172.32.0.1", "example.com", "100.64.0.1"] {
        assert!(!is_private_or_loopback_host(host), "{host} must be public");
    }
    // The WHATWG parser normalizes a decimal IPv4 host before the filter.
    assert!(is_local_base_url("http://2130706433:1234/v1"));
}

#[test]
fn safe_target_url_enforces_scheme_host_and_credentials() {
    assert!(is_safe_provider_target_url("https://example.com/v1"));
    assert!(is_safe_provider_target_url("https://example.com/v1?q=1"));
    assert!(is_safe_provider_target_url("http://127.0.0.1:1234/v1"));
    assert!(is_safe_provider_target_url("http://localhost:11434/v1"));
    assert!(!is_safe_provider_target_url("http://example.com/v1"));
    assert!(!is_safe_provider_target_url("https://169.254.169.254/latest"));
    assert!(!is_safe_provider_target_url("ftp://example.com/v1"));
    assert!(!is_safe_provider_target_url("https://user:pass@example.com/v1"));
    assert!(!is_safe_provider_target_url("not a url"));

    assert!(is_local_base_url("http://localhost:11434"));
    assert!(is_local_base_url("http://192.168.1.9:8080"));
    assert!(!is_local_base_url("https://example.com"));
    assert!(!is_local_base_url("not a url"));
}

// ── Base-URL normalization ─────────────────────────────────────────────

#[test]
fn normalize_provider_url_strips_all_six_suffixes() {
    let cases = [
        ("https://api.openai.com/v1/chat/completions", "https://api.openai.com/v1"),
        ("https://api.anthropic.com/v1/messages", "https://api.anthropic.com/v1"),
        ("https://example.com/v1/responses", "https://example.com/v1"),
        ("https://example.com/v1/models", "https://example.com/v1"),
        ("https://example.com/v1/chat", "https://example.com/v1"),
        ("https://example.com/v1/completions", "https://example.com/v1"),
    ];
    for (input, expected) in cases {
        assert_eq!(normalize_provider_url(input).unwrap(), expected, "{input}");
    }
    assert_eq!(
        normalize_provider_url("https://example.com/v1/").unwrap(),
        "https://example.com/v1"
    );
    assert_eq!(
        normalize_provider_url("https://example.com/").unwrap(),
        "https://example.com"
    );
    assert_eq!(
        normalize_provider_url("https://example.com/v1").unwrap(),
        "https://example.com/v1"
    );
    assert_eq!(
        normalize_provider_url("http://127.0.0.1:11434/v1").unwrap(),
        "http://127.0.0.1:11434/v1"
    );
}

#[test]
fn normalize_provider_url_rejects_with_the_js_messages() {
    assert_eq!(
        normalize_provider_url("https://169.254.169.254/v1").unwrap_err(),
        "Provider URLs cannot point at a link-local address (169.254.x.x). That range includes the cloud metadata service."
    );
    assert_eq!(
        normalize_provider_url("http://example.com/v1").unwrap_err(),
        "Provider URLs must use HTTPS. HTTP is allowed only for localhost and private LAN addresses."
    );
    for input in [
        "https://user:pass@example.com/v1",
        "https://example.com/v1?x=1",
        "https://example.com/v1#frag",
    ] {
        assert_eq!(
            normalize_provider_url(input).unwrap_err(),
            "Provider URLs cannot include credentials, query parameters, or fragments."
        );
    }
    assert_eq!(normalize_provider_url("not a url").unwrap_err(), "Invalid URL");
}

// ── Reasoning helpers ─────────────────────────────────────────────────

#[test]
fn merge_reasoning_parts_dedupes_by_containment() {
    assert_eq!(merge_reasoning_parts(&["a", "b"], ""), "ab");
    assert_eq!(merge_reasoning_parts(&["abc", "bc"], ""), "abc");
    assert_eq!(merge_reasoning_parts(&["bc", "abc"], ""), "abc");
    assert_eq!(merge_reasoning_parts(&["", "x", ""], "-"), "x");
    assert_eq!(merge_reasoning_parts(&["one", "two"], "|"), "one|two");
}

#[test]
fn extract_reasoning_fields_reads_all_aliases() {
    let record = json!({
        "reasoning_content": "r1",
        "reasoning_details": [{ "text": "r2" }],
    });
    assert_eq!(extract_reasoning_fields(&record), "r1r2");
    assert_eq!(
        extract_reasoning_fields(&json!({ "reasoning": "abc", "reasoning_content": "bc" })),
        "abc"
    );
    assert_eq!(extract_reasoning_fields(&json!("nope")), "");
    assert_eq!(extract_reasoning_fields(&Value::Null), "");
}

#[test]
fn extract_reasoning_payload_handles_strings_arrays_and_objects() {
    assert_eq!(extract_reasoning_payload(&json!("hi")), "hi");
    assert_eq!(extract_reasoning_payload(&json!(["a", "b"])), "ab");
    assert_eq!(
        extract_reasoning_payload(&json!({ "thinking": "t", "summary": "s" })),
        "st"
    );
    assert_eq!(extract_reasoning_payload(&json!(42)), "");
}

#[test]
fn split_chat_content_separates_thinking_from_answer() {
    let plain = split_chat_content_payload(&json!("hello"));
    assert_eq!(plain, ChatContentPayload { text: "hello".into(), reasoning: String::new() });

    let split = split_chat_content_payload(&json!([
        { "type": "text", "text": "hi" },
        { "type": "thinking", "thinking": "why" },
        { "type": "reasoning", "text": "because" },
        { "type": "text", "text": "there" },
        { "thought": true, "text": "hmm" },
    ]));
    assert_eq!(split.text, "hi\nthere");
    assert_eq!(split.reasoning, "whybecausehmm");

    let not_array = split_chat_content_payload(&json!(7));
    assert_eq!(not_array, ChatContentPayload::default());
}

#[test]
fn classify_reasoning_gateway_matches_suffix_hosts() {
    assert_eq!(
        classify_reasoning_gateway("https://openrouter.ai/api/v1"),
        Some(ReasoningGateway::OpenRouter)
    );
    assert_eq!(
        classify_reasoning_gateway("openrouter.ai"),
        Some(ReasoningGateway::OpenRouter)
    );
    assert_eq!(
        classify_reasoning_gateway("https://api.kilocode.ai/v1"),
        Some(ReasoningGateway::Kilocode)
    );
    assert_eq!(
        classify_reasoning_gateway("https://kilo.ai"),
        Some(ReasoningGateway::Kilocode)
    );
    assert_eq!(classify_reasoning_gateway("https://example.com"), None);
    assert_eq!(classify_reasoning_gateway("https://notopenrouter.ai"), None);
}

#[test]
fn request_reasoning_side_channel_sets_the_flag_only_when_asked() {
    let mut params = Map::new();
    request_reasoning_side_channel("https://openrouter.ai/api", "", "high", &mut params);
    assert_eq!(params.get("include_reasoning"), Some(&Value::Bool(true)));

    let mut params = Map::new();
    request_reasoning_side_channel("https://api.example.com", "deepseek-chat", "medium", &mut params);
    assert_eq!(params.get("include_reasoning"), Some(&Value::Bool(true)));

    let mut params = Map::new();
    request_reasoning_side_channel("https://api.example.com", "gpt-4o", "high", &mut params);
    assert!(params.is_empty());

    let mut params = Map::new();
    request_reasoning_side_channel("https://openrouter.ai/api", "", "off", &mut params);
    assert!(params.is_empty());
}

// ── Anthropic thinking ────────────────────────────────────────────────

#[test]
fn anthropic_thinking_gate_honours_every_condition() {
    let capable = AnthropicThinkingInput {
        model_id: Some("claude-sonnet-4-20250514"),
        max_tokens: Some(4096),
        ..Default::default()
    };
    assert!(anthropic_should_send_thinking(&capable));

    assert!(!anthropic_should_send_thinking(&AnthropicThinkingInput {
        json_mode: true,
        ..capable.clone()
    }));
    assert!(!anthropic_should_send_thinking(&AnthropicThinkingInput {
        reasoning_effort: Some("off"),
        ..capable.clone()
    }));
    assert!(!anthropic_should_send_thinking(&AnthropicThinkingInput {
        max_tokens: Some(1024),
        ..capable.clone()
    }));
    assert!(anthropic_should_send_thinking(&AnthropicThinkingInput {
        max_tokens: Some(1025),
        ..capable.clone()
    }));
    assert!(!anthropic_should_send_thinking(&AnthropicThinkingInput {
        capability_override: Some(false),
        ..capable.clone()
    }));

    let forced = AnthropicThinkingInput {
        model_id: Some("gpt-4o"),
        capability_override: Some(true),
        ..Default::default()
    };
    assert!(anthropic_should_send_thinking(&forced));

    let by_name = AnthropicThinkingInput {
        display_name: Some("claude-opus-4"),
        ..Default::default()
    };
    assert!(anthropic_should_send_thinking(&by_name));
}

#[test]
fn thinking_budget_scales_by_effort_and_clamps() {
    assert_eq!(claude_thinking_budget_tokens(4096, None), 1433);
    assert_eq!(claude_thinking_budget_tokens(4096, Some("low")), 1024);
    assert_eq!(claude_thinking_budget_tokens(4096, Some("medium")), 1433);
    assert_eq!(claude_thinking_budget_tokens(4096, Some("high")), 2252);
    assert_eq!(claude_thinking_budget_tokens(4096, Some("max")), 3481);
    assert_eq!(claude_thinking_budget_tokens(2000, Some("max")), 1700);
    assert_eq!(claude_thinking_budget_tokens(1100, Some("low")), 1024);
    assert_eq!(claude_thinking_budget_tokens(1024, Some("high")), 1023);
}

#[test]
fn anthropic_thinking_fields_omits_temperature_when_thinking() {
    let active = anthropic_thinking_fields(&AnthropicThinkingInput {
        model_id: Some("claude-sonnet-4"),
        max_tokens: Some(4096),
        temperature: Some(0.2),
        ..Default::default()
    });
    assert_eq!(active.temperature, None);
    assert_eq!(
        active.thinking,
        Some(json!({ "type": "enabled", "budget_tokens": 1433 }))
    );

    let inactive = anthropic_thinking_fields(&AnthropicThinkingInput {
        model_id: Some("gpt-4o"),
        temperature: Some(0.2),
        ..Default::default()
    });
    assert_eq!(inactive.temperature, Some(0.2));
    assert_eq!(inactive.thinking, None);

    let defaulted = anthropic_thinking_fields(&AnthropicThinkingInput::default());
    assert_eq!(defaulted.temperature, Some(0.7));
}

#[test]
fn claude_traits_follow_family_and_version() {
    let adaptive = [
        ("claude-opus-5-6", true),
        ("claude-sonnet-5-6", true),
        ("anthropic/claude-sonnet-5", true),
        ("us.anthropic.claude-opus-4-7-v1:0", true),
        ("claude-haiku-5-5", true),
        ("claude-fable-5-2", true),
        ("Claude Opus 6", true),
        ("anthropic/claude-opus-4.6", false),
        ("claude-sonnet-4-6", false),
    ];
    for (id, rejects_sampling) in adaptive {
        assert_eq!(
            claude_model_traits(Some(id), None),
            ClaudeModelTraits {
                thinking: Some(ClaudeThinking::Adaptive),
                rejects_sampling,
            },
            "{id}"
        );
    }
    for id in [
        "claude-sonnet-4-20250514",
        "claude-opus-4-5",
        "claude-haiku-4-5-20251001",
        "claude-3-7-sonnet-latest",
    ] {
        assert_eq!(
            claude_model_traits(Some(id), None).thinking,
            Some(ClaudeThinking::Budget),
            "{id}"
        );
    }
    for id in ["claude-3-5-haiku-latest", "gpt-5", "gemini-3-pro", ""] {
        assert_eq!(claude_model_traits(Some(id), None).thinking, None, "{id}");
    }
    // The provider's name must not override a versioned id.
    assert_eq!(
        claude_model_traits(Some("claude-haiku-3"), Some("Claude Opus 5.6")).thinking,
        None
    );
}

#[test]
fn adaptive_models_get_effort_and_never_a_budget_or_temperature() {
    let fields = |effort: Option<&str>, json_mode: bool, capability: Option<bool>| {
        anthropic_thinking_fields(&AnthropicThinkingInput {
            model_id: Some("claude-opus-5-6"),
            capability_override: capability,
            max_tokens: Some(8192),
            temperature: Some(0.2),
            json_mode,
            reasoning_effort: effort,
            tool_continuation: true,
            ..Default::default()
        })
    };
    let adaptive = Some(json!({ "type": "adaptive", "display": "summarized" }));
    let effort = |tier: &str| Some(json!({ "effort": tier }));
    assert_eq!(fields(Some("max"), false, None).thinking, adaptive);
    assert_eq!(fields(Some("max"), false, None).output_config, effort("max"));
    assert_eq!(fields(Some("auto"), false, None).thinking, adaptive);
    assert_eq!(fields(Some("auto"), false, None).output_config, None);
    assert_eq!(fields(Some("off"), false, None).thinking, None);
    assert_eq!(fields(Some("off"), false, None).output_config, effort("low"));
    assert_eq!(fields(Some("high"), true, None).thinking, None);
    assert_eq!(fields(Some("high"), true, None).output_config, effort("high"));
    assert_eq!(
        fields(Some("high"), false, Some(false)),
        AnthropicThinkingFields::default()
    );
    for tier in ["auto", "off", "low", "medium", "high", "max"] {
        assert_eq!(fields(Some(tier), false, None).temperature, None);
    }
}

#[test]
fn budget_models_do_not_think_while_answering_a_tool_call() {
    let fields = anthropic_thinking_fields(&AnthropicThinkingInput {
        model_id: Some("claude-opus-4-5"),
        max_tokens: Some(8192),
        temperature: Some(0.3),
        tool_continuation: true,
        ..Default::default()
    });
    assert_eq!(fields.thinking, None);
    assert_eq!(fields.temperature, Some(0.3));
}

#[test]
fn openai_shaped_bodies_lose_what_current_claude_refuses() {
    let body = |model: &str| {
        let mut body = json!({ "model": model, "temperature": 0.7, "tool_choice": "required" })
            .as_object()
            .unwrap()
            .clone();
        drop_unsupported_claude_params(&mut body);
        Value::Object(body)
    };
    assert_eq!(
        body("anthropic/claude-opus-5.6"),
        json!({ "model": "anthropic/claude-opus-5.6", "tool_choice": "auto" })
    );
    assert_eq!(body("gpt-5")["temperature"], json!(0.7));
    assert_eq!(body("claude-sonnet-4-6")["tool_choice"], json!("required"));
}

#[test]
fn cached_system_is_none_for_empty_text() {
    assert_eq!(anthropic_cached_system(""), None);
    assert_eq!(
        anthropic_cached_system("sys"),
        Some(json!([{
            "type": "text",
            "text": "sys",
            "cache_control": { "type": "ephemeral" },
        }]))
    );
}

#[test]
fn anthropic_cache_policy_marks_tool_system_and_trailing_message() {
    let mut body = json!({
        "tools": [{ "name": "t1" }, { "name": "t2" }],
        "system": [{ "type": "text", "text": "base" }],
        "messages": [
            { "role": "user", "content": "first" },
            { "role": "assistant", "content": [{ "type": "text", "text": "reply" }] }
        ]
    })
    .as_object()
    .unwrap()
    .clone();
    apply_anthropic_cache_policy(&mut body);
    assert!(body["tools"][0].get("cache_control").is_none());
    assert_eq!(body["tools"][1]["cache_control"], json!({ "type": "ephemeral" }));
    assert_eq!(body["system"][0]["cache_control"], json!({ "type": "ephemeral" }));
    assert_eq!(
        body["messages"][1]["content"][0]["cache_control"],
        json!({ "type": "ephemeral" })
    );
}

#[test]
fn effective_temperature_omits_only_for_messages_with_thinking() {
    let chat = effective_temperature(&TemperatureInput {
        api_format: Some("chat_completions"),
        thinking: AnthropicThinkingInput {
            temperature: Some(0.4),
            ..Default::default()
        },
    });
    assert_eq!(chat.temperature, Some(0.4));
    assert_eq!(chat.requested, 0.4);
    assert_eq!(chat.omitted_because, None);

    let thinking = effective_temperature(&TemperatureInput {
        api_format: Some("messages"),
        thinking: AnthropicThinkingInput {
            model_id: Some("claude-sonnet-4"),
            max_tokens: Some(4096),
            temperature: Some(0.4),
            ..Default::default()
        },
    });
    assert_eq!(thinking.temperature, None);
    assert_eq!(thinking.requested, 0.4);
    assert_eq!(thinking.omitted_because, Some("thinking"));

    let plain = effective_temperature(&TemperatureInput {
        api_format: Some("messages"),
        thinking: AnthropicThinkingInput {
            model_id: Some("gpt-4o"),
            ..Default::default()
        },
    });
    assert_eq!(plain.temperature, Some(0.7));
    assert_eq!(plain.omitted_because, None);
}

// ── Gemini thinking ───────────────────────────────────────────────────

#[test]
fn gemini_thinking_params_respects_json_off_and_model() {
    assert_eq!(gemini_thinking_params(true, Some("gemini-2.0"), None, None), None);
    assert_eq!(gemini_thinking_params(false, Some("gemini-2.0"), Some("off"), None), None);
    assert_eq!(gemini_thinking_params(false, Some("gpt-4"), None, None), None);
    assert_eq!(
        gemini_thinking_params(false, Some("gemini-2.0-flash"), None, None),
        Some(json!({ "includeThoughts": true, "thinkingBudget": 8192 }))
    );
    assert_eq!(
        gemini_thinking_params(false, Some("thinking-model"), Some("high"), Some(4096)),
        Some(json!({ "includeThoughts": true, "thinkingBudget": 4095 }))
    );
    // An empty model id probes as "gemini" (the JS `id || 'gemini'`).
    assert_eq!(
        gemini_thinking_params(false, None, Some("low"), None),
        Some(json!({ "includeThoughts": true, "thinkingBudget": 2048 }))
    );
    assert_eq!(gemini_thinking_params(false, Some("gemini-2.0"), None, Some(1000)), None);
}

#[test]
fn gemini_thinking_budget_scales_and_clamps() {
    assert_eq!(gemini_thinking_budget(Some("low"), None), Some(2048));
    assert_eq!(gemini_thinking_budget(None, None), Some(8192));
    assert_eq!(gemini_thinking_budget(Some("max"), None), Some(16384));
    assert_eq!(gemini_thinking_budget(Some("high"), Some(5000)), Some(4999));
    assert_eq!(gemini_thinking_budget(Some("high"), Some(1024)), None);
    assert_eq!(gemini_thinking_budget(Some("high"), Some(0)), Some(8192));
    assert_eq!(gemini_thinking_budget(Some("high"), Some(-5)), Some(8192));
}
