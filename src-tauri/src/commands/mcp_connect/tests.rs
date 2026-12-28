use super::clients::build_client_specs_with_codex_home;
use super::files::now_nanos;
use super::*;

#[test]
fn json_merge_preserves_existing_servers_unrelated_keys_and_custom_august_fields() {
    let existing = "\u{feff}{\n  \"theme\": \"dark\",\n  \"mcpServers\": {\n    \"github\": { \"command\": \"npx\", \"args\": [\"-y\", \"@modelcontextprotocol/server-github\"] },\n    \"august\": { \"command\": \"old-august\", \"args\": [], \"env\": { \"AUGUST_BRIDGE_URL\": \"http://127.0.0.1:9999\" }, \"autoApprove\": [\"august_status\"] }\n  }\n}";
    let merged = merge_json_mcp_config(Some(existing), "C:/app/august-mcp.exe").unwrap();
    let val: Value = serde_json::from_str(&merged).unwrap();
    assert_eq!(val["theme"], "dark");
    assert!(val["mcpServers"]["github"].is_object());
    assert_eq!(val["mcpServers"]["august"]["command"], "C:/app/august-mcp.exe");
    assert_eq!(val["mcpServers"]["august"]["args"], json!([]));
    assert_eq!(val["mcpServers"]["august"]["env"]["AUGUST_BRIDGE_URL"], "http://127.0.0.1:9999");
    assert_eq!(val["mcpServers"]["august"]["autoApprove"], json!(["august_status"]));
}

#[test]
fn json_merge_refuses_corrupt_existing_json() {
    let err = merge_json_mcp_config(Some("{ invalid json"), "C:/app/august-mcp.exe").unwrap_err();
    assert!(err.contains("refusing to overwrite"));
}

#[test]
fn codex_toml_merge_preserves_array_of_tables_comments_and_extra_august_keys() {
    let existing = "\u{feff}model = \"o3\" # note with \"\"\" quotes\n\n[mcp_servers.\"august\"] # added earlier\ncommand = \"old-august\"\nargs = []\nstartup_timeout_sec = 45\n\n[[projects]]\npath = \"C:/Dev/augustTrading\"\n\n[features] # beta flags must survive!\nfoo = true\n\n[mcp_servers.august.env]\nFOO = \"bar\"\n";
    let merged = merge_codex_toml_config(Some(existing), "C:\\app\\august-mcp.exe").unwrap();
    assert!(merged.contains("model = \"o3\" # note with \"\"\" quotes"));
    assert!(merged.contains("startup_timeout_sec = 45"), "extra august key lost:\n{merged}");
    assert!(merged.contains("[[projects]]\npath = \"C:/Dev/augustTrading\""), "array of tables lost:\n{merged}");
    assert!(merged.contains("[features] # beta flags must survive!\nfoo = true"));
    assert!(merged.contains("[mcp_servers.august.env]\nFOO = \"bar\""));
    assert!(!merged.contains("old-august"));
    assert_eq!(merged.matches("[mcp_servers.august]").count(), 1, "duplicate table:\n{merged}");
    assert!(merged.contains("command = \"C:\\\\app\\\\august-mcp.exe\""));
}

#[test]
fn codex_toml_refuses_inline_table_duplicate_and_ignores_multiline_fake_header() {
    let inline = "[mcp_servers]\naugust = { command = \"old\", args = [] }\n";
    let err = merge_codex_toml_config(Some(inline), "C:/app/august-mcp.exe").unwrap_err();
    assert!(err.contains("inline/dotted"));

    let quoted_dotted = "mcp_servers . \"august\" . command = \"old\"\n";
    let err2 = merge_codex_toml_config(Some(quoted_dotted), "C:/app/august-mcp.exe").unwrap_err();
    assert!(err2.contains("inline/dotted"));

    let fake_in_multiline = "notes = \"\"\"\n[mcp_servers.august]\n\"\"\"\n";
    assert!(!is_toml_connected_str(fake_in_multiline));
    assert!(is_toml_connected_str("[mcp_servers.august]\ncommand = \"x\"\n"));
}

#[test]
fn codex_toml_replaces_multiline_args_and_handles_literal_triple_quotes() {
    let existing = "quote_lit = '\"\"\"'\n\n[mcp_servers.august]\ncommand = \"node\"\nargs = [\n  \"C:/old/august-mcp.cjs\"\n]\nstartup_timeout_sec = 30\n\n[other]\nk = 1\n";
    let merged = merge_codex_toml_config(Some(existing), "C:/app/august-mcp.exe").unwrap();
    assert!(!merged.contains("august-mcp.cjs"), "stale multiline arg leaked:\n{merged}");
    assert!(merged.contains("startup_timeout_sec = 30"));
    assert!(merged.contains("[other]\nk = 1"));
    assert_eq!(merged.matches("[mcp_servers.august]").count(), 1);
}

#[test]
fn client_detection_avoids_gemini_false_positive_and_honors_codex_home_and_modern_antigravity() {
    let dir = std::env::temp_dir().join(format!("august-mcp-detect-test-{}", now_nanos()));
    let home = dir.join("home");
    let appdata = dir.join("appdata");
    let custom_codex = dir.join("custom-codex");
    fs::create_dir_all(home.join(".gemini").join("config")).unwrap();
    fs::create_dir_all(&custom_codex).unwrap();

    let specs = build_client_specs_with_codex_home(&home, &appdata, Some(&custom_codex));
    let agy = specs.iter().find(|s| s.id == "antigravity").unwrap();
    let gemini = specs.iter().find(|s| s.id == "gemini").unwrap();
    let codex = specs.iter().find(|s| s.id == "codex").unwrap();

    assert_eq!(agy.config_path, home.join(".gemini").join("config").join("mcp_config.json"));
    assert_eq!(detect_client_status(agy)["installed"], true);
    assert_eq!(detect_client_status(gemini)["installed"], false);
    assert_eq!(codex.config_path, custom_codex.join("config.toml"));
    assert_eq!(detect_client_status(codex)["installed"], true);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn install_refuses_non_utf8_config_without_wiping_it() {
    let dir = std::env::temp_dir().join(format!("august-mcp-utf16-test-{}", now_nanos()));
    fs::create_dir_all(&dir).unwrap();
    let cfg = dir.join("mcp_config.json");
    let bad_bytes: [u8; 6] = [0xFF, 0xFE, 0x7B, 0x00, 0x7D, 0x00];
    fs::write(&cfg, bad_bytes).unwrap();

    let spec = ClientSpec {
        id: "antigravity",
        label: "Antigravity",
        config_path: cfg.clone(),
        detect_dir: dir.clone(),
        format: ConfigFormat::JsonMcpServers,
    };
    let err = install_client_config(&spec, "C:/bin/august-mcp.exe").unwrap_err();
    assert!(err.contains("refusing to overwrite"));
    assert_eq!(fs::read(&cfg).unwrap(), bad_bytes);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn install_creates_backup_and_preserves_peers_on_disk() {
    let dir = std::env::temp_dir().join(format!("august-mcp-connect-test-{}", now_nanos()));
    fs::create_dir_all(&dir).unwrap();
    let cfg = dir.join("mcp_config.json");
    fs::write(&cfg, r#"{"mcpServers":{"existing":{"command":"keep-me","args":[]}}}"#).unwrap();

    let spec = ClientSpec {
        id: "antigravity",
        label: "Antigravity",
        config_path: cfg.clone(),
        detect_dir: dir.clone(),
        format: ConfigFormat::JsonMcpServers,
    };
    let res = install_client_config(&spec, "C:/bin/august-mcp.exe").unwrap();
    assert_eq!(res["ok"], true);
    assert!(res["backupPath"].as_str().is_some());
    let saved: Value = serde_json::from_str(&fs::read_to_string(&cfg).unwrap()).unwrap();
    assert_eq!(saved["mcpServers"]["existing"]["command"], "keep-me");
    assert_eq!(saved["mcpServers"]["august"]["command"], "C:/bin/august-mcp.exe");
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn codex_toml_with_accents_in_a_multiline_text_is_read() {
    let existing = "notes = \"\"\"Réponds en français → court\n\"\"\"\n\n[other]\nk = 1\n";
    assert!(!is_toml_connected_str(existing));
    let merged = merge_codex_toml_config(Some(existing), "C:/app/august-mcp.exe").unwrap();
    assert!(merged.starts_with(existing));
    assert!(is_toml_connected_str(&merged));
}
