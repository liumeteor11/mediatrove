#[cfg(test)]
mod tests {
    // Removed unused imports and tempfile dependency
}

#[test]
fn test_media_item_serialization() {
    let item = crate::models::MediaItem {
        id: "123".to_string(),
        title: "Test Movie".to_string(),
        director_or_author: "Director".to_string(),
        description: "Desc".to_string(),
        release_date: "2024".to_string(),
        kind: "Movie".to_string(),
        is_ongoing: false,
        latest_update_info: None,
        category: None,
        saved_at: None,
        poster_url: None,
        rating: None,
        cast: None,
        tmdb_id: None,
        tmdb_media_type: None,
        user_progress: Some("S2E4".to_string()),
        total_episodes: Some(13),
        seasons: Some(vec![crate::models::SeasonInfo {
            season: 2,
            total: 13,
            released: Some(4),
        }]),
        poster_failed_at: Some(1700000000000),
        episode_source: None,
        update_conflict: None,
        poster_local_at: None,
        notification_enabled: None,
        last_checked_at: None,
        has_new_update: None,
        user_review: None,
        custom_poster_url: None,
        last_edited_at: None,
        status: None,
        added_at: None,
        user_rating: None,
        parent_collection_id: None,
        is_collection: None,
        is_pinned: Some(true),
        content_lang: Some("en".to_string()),
    };

    let json = serde_json::to_string(&item).unwrap();
    assert!(json.contains("\"title\":\"Test Movie\""));
    assert!(json.contains("\"type\":\"Movie\""));
    assert!(json.contains("\"isPinned\":true"));
    // The metadata-language stamp keeps its camelCase name in storage.
    assert!(json.contains("\"contentLang\":\"en\""));
    // New tracking fields keep their camelCase names in storage.
    assert!(json.contains("\"totalEpisodes\":13"));
    assert!(json.contains("\"seasons\":[{\"season\":2,\"total\":13,\"released\":4}]"));
    assert!(json.contains("\"posterFailedAt\":1700000000000"));

    // Old-version records without the new fields still load (backward
    // compatibility): missing optional fields deserialize as None.
    let old_json = r#"{"id":"old","title":"Old","directorOrAuthor":"","description":"","releaseDate":"","type":"Book","isOngoing":false}"#;
    let old_item: crate::models::MediaItem = serde_json::from_str(old_json).unwrap();
    assert!(old_item.total_episodes.is_none());
    assert!(old_item.seasons.is_none());
    assert!(old_item.poster_failed_at.is_none());
    assert!(old_item.content_lang.is_none());
}

#[test]
fn test_duckduckgo_parsing() {
    let html = r#"
    <!DOCTYPE html>
    <html>
    <body>
        <div class="result results_links_deep highlight_d">
            <div class="result__body">
                <h2 class="result__title">
                    <a class="result__a" href="https://example.com/movie">Test Movie (2024)</a>
                </h2>
                <div class="result__snippet">This is a description of the test movie.</div>
            </div>
        </div>
        <div class="result results_links_deep highlight_d">
            <div class="result__body">
                <h2 class="result__title">
                    <a class="result__a" href="https://duckduckgo.com/l/?uddg=https%3A%2F%2Fother.com%2Ffoo">Redirected Link</a>
                </h2>
                <div class="result__snippet">Redirect test</div>
            </div>
        </div>
    </body>
    </html>
    "#;

    let results = crate::parse_duckduckgo_response_body(html);
    
    assert_eq!(results.len(), 2);
    
    assert_eq!(results[0].title, "Test Movie (2024)");
    assert_eq!(results[0].link, "https://example.com/movie");
    assert_eq!(results[0].snippet, "This is a description of the test movie.");
    
    // Check uddg decoding
    assert_eq!(results[1].title, "Redirected Link");
    assert_eq!(results[1].link, "https://other.com/foo");
}

#[test]
fn test_duckduckgo_ia_empty_abstract_filtered() {
    // The Instant Answer API returns empty strings (not nulls) for unknown
    // queries; those must not produce an all-empty placeholder item.
    let empty = serde_json::json!({
        "AbstractText": "",
        "AbstractURL": "",
        "Heading": "",
        "RelatedTopics": []
    });
    let results = crate::parse_duckduckgo_ia(&empty);
    assert!(results.is_empty(), "empty abstract strings must yield no results");

    // A real abstract plus related topics parse as before.
    let body = serde_json::json!({
        "AbstractText": "Inception is a 2010 film.",
        "AbstractURL": "https://example.com/inception",
        "Heading": "Inception",
        "RelatedTopics": [
            { "Text": "Related topic one", "FirstURL": "https://example.com/one" },
            { "Text": "", "FirstURL": "https://example.com/empty-text" }
        ]
    });
    let results = crate::parse_duckduckgo_ia(&body);
    assert_eq!(results.len(), 2);
    assert_eq!(results[0].title, "Inception");
    assert_eq!(results[0].link, "https://example.com/inception");
    assert_eq!(results[0].snippet, "Inception is a 2010 film.");
    assert_eq!(results[1].link, "https://example.com/one");
}

#[test]
fn test_search_cache_ttl_empty_payload() {
    // Empty result sets must expire on the short TTL so transient outages
    // get retried soon; non-empty payloads keep the full TTL.
    let empty = serde_json::to_string(&Vec::<crate::SearchResultItem>::new()).unwrap();
    assert_eq!(crate::search_cache_ttl_ms(&empty), 5 * 60 * 1000);
    assert_eq!(crate::search_cache_ttl_ms("[]"), 5 * 60 * 1000);

    let non_empty = serde_json::to_string(&[crate::SearchResultItem {
        title: "t".to_string(),
        snippet: "s".to_string(),
        link: "https://example.com".to_string(),
        image: None,
        metadata: None,
    }]).unwrap();
    assert_eq!(crate::search_cache_ttl_ms(&non_empty), crate::SEARCH_CACHE_TTL_MS);
    // Malformed payloads fall back to the full TTL rather than panicking.
    assert_eq!(crate::search_cache_ttl_ms("not json"), crate::SEARCH_CACHE_TTL_MS);
}

#[test]
fn test_douban_request_headers() {
    let headers = crate::douban_request_headers();
    let ua = headers.get(reqwest::header::USER_AGENT).expect("UA header").to_str().unwrap();
    assert!(ua.starts_with("Mozilla/5.0"), "douban requests must use a browser UA, got: {}", ua);
    let lang = headers.get(reqwest::header::ACCEPT_LANGUAGE).expect("Accept-Language header").to_str().unwrap();
    assert!(lang.starts_with("zh-CN"), "douban requests must prefer Chinese, got: {}", lang);
    assert!(headers.get(reqwest::header::REFERER).is_some());
    assert!(headers.get(reqwest::header::ACCEPT).is_some());
}

#[test]
fn test_pick_bilibili_cover_matches_title_and_season() {
    let payload = serde_json::json!({
        "code": 0,
        "data": { "result": [
            // First result is a generic season-only title and must not win
            // despite its huge play count.
            { "title": "<em class=\"keyword\">第三季</em>", "pic": "//i0.hdslb.com/generic.jpg", "arcurl": "http://www.bilibili.com/video/av1", "author": "x", "play": 9999999 },
            { "title": "<em class=\"keyword\">污染者</em> 第三季 第一集", "pic": "//i1.hdslb.com/wuran.jpg", "arcurl": "http://www.bilibili.com/video/av2", "author": "低雅人士zxstudio", "play": 100 },
            // A different season must never stand in for the requested one.
            { "title": "污染者 第二季 第一集", "pic": "//i2.hdslb.com/wuran-s2.jpg", "arcurl": "http://www.bilibili.com/video/av3", "author": "x", "play": 1000 }
        ] }
    });
    let picked = crate::pick_bilibili_cover("《污染者》 第三季", &payload).expect("should pick a cover");
    assert_eq!(picked["image"], "https://i1.hdslb.com/wuran.jpg");
    assert_eq!(picked["url"], "https://www.bilibili.com/video/av2");
    assert_eq!(picked["title"], "污染者 第三季 第一集");
}

#[test]
fn test_pick_bilibili_cover_rejects_unrelated() {
    let payload = serde_json::json!({
        "code": 0,
        "data": { "result": [
            { "title": "司思", "pic": "//i0.hdslb.com/sisi.jpg", "arcurl": "http://x", "author": "a", "play": 1000 }
        ] }
    });
    assert!(crate::pick_bilibili_cover("探明司", &payload).is_none());
}

#[test]
fn test_bili_season_parsing() {
    assert_eq!(crate::bili_strip_season("污染者第三季"), "污染者");
    assert_eq!(crate::bili_season_info("signalseason2").map(|(_, _, n)| n), Some(2));
    assert_eq!(crate::bili_season_info("污染者第十二季").map(|(_, _, n)| n), Some(12));
    assert_eq!(crate::bili_season_info("污染者第3季第1集").map(|(_, _, n)| n), Some(3));
    assert_eq!(crate::bili_strip_season("探明司"), "探明司");
}

#[test]
fn test_distilled_character_serialization() {
    use crate::models::{CharacterCorrection, DistilledCharacter, ExpressionDNA};

    let character = DistilledCharacter {
        id: "char-1".to_string(),
        name: "Sherlock".to_string(),
        aliases: vec!["Holmes".to_string()],
        source_title: "A Study in Scarlet".to_string(),
        source_media_id: Some("media-9".to_string()),
        source_type: Some("Book".to_string()),
        tagline: Some("Consulting detective".to_string()),
        appearance: None,
        personality: vec!["observant".to_string()],
        mental_models: vec!["deduction first".to_string()],
        decision_heuristics: vec![],
        interpersonal: None,
        boundaries: vec![],
        background: None,
        expression: Some(ExpressionDNA {
            tone: Some("sharp".to_string()),
            formality: 3,
            catchphrases: vec!["Elementary".to_string()],
            vocabulary: vec![],
            sentence_style: None,
            example_lines: vec!["When you have eliminated the impossible...".to_string()],
        }),
        relationships: vec![],
        quotes: vec!["Data! Data! Data!".to_string()],
        external_views: vec![],
        timeline: vec![],
        corrections: vec![CharacterCorrection {
            scene: "greeting a client".to_string(),
            wrong: "coldly ignores them".to_string(),
            correct: "politely asks for details".to_string(),
            created_at: 100.0,
        }],
        version: 2,
        avatar_url: None,
        greeting: Some("The game is afoot!".to_string()),
        created_at: 1.0,
        updated_at: 2.0,
    };

    let json = serde_json::to_string(&character).unwrap();
    assert!(json.contains("\"sourceTitle\":\"A Study in Scarlet\""));
    assert!(json.contains("\"mentalModels\":[\"deduction first\"]"));
    assert!(json.contains("\"sentenceStyle\":null"));
    assert!(json.contains("\"createdAt\":100.0"));

    // Round-trip: missing optional/default fields must deserialize cleanly
    // (older frontend payloads / hand-written JSON).
    let minimal: DistilledCharacter = serde_json::from_str(
        r#"{"id":"c2","name":"Rin","sourceTitle":"Fate","createdAt":1.0,"updatedAt":1.0}"#,
    )
    .unwrap();
    assert_eq!(minimal.version, 0);
    assert!(minimal.aliases.is_empty());
    assert!(minimal.corrections.is_empty());
    assert!(minimal.expression.is_none());
}

#[test]
fn test_chat_session_serialization() {
    use crate::models::{ChatMessage, ChatSession};

    let session = ChatSession {
        id: "s-1".to_string(),
        character_id: "char-1".to_string(),
        title: "First talk".to_string(),
        summary: Some("Earlier they discussed the case.".to_string()),
        summarized_up_to: 4,
        messages: vec![ChatMessage {
            id: "m-1".to_string(),
            role: "user".to_string(),
            content: "Hello".to_string(),
            attachments: None,
            created_at: 5.0,
        }],
        created_at: 1.0,
        updated_at: 6.0,
    };

    let json = serde_json::to_string(&session).unwrap();
    assert!(json.contains("\"characterId\":\"char-1\""));
    assert!(json.contains("\"summarizedUpTo\":4"));
    // Attachments are absent on plain messages so persisted pre-attachment
    // sessions round-trip byte-compatibly.
    assert!(!json.contains("attachments"));

    let parsed: ChatSession = serde_json::from_str(&json).unwrap();
    assert_eq!(parsed.messages.len(), 1);
    assert!(parsed.messages[0].attachments.is_none());
    assert_eq!(parsed.summarized_up_to, 4);

    // A message carrying attachments round-trips its file ids.
    let with_att: ChatMessage = serde_json::from_str(
        r#"{"id":"m2","role":"user","content":"see file","attachments":[{"fileId":"file-api-x","name":"a.pdf","size":10}],"createdAt":2.0}"#,
    )
    .unwrap();
    assert_eq!(with_att.attachments.as_ref().unwrap()[0].file_id, "file-api-x");

    // Minimal payload without optional fields (summary/messages default).
    let minimal: ChatSession = serde_json::from_str(
        r#"{"id":"s2","characterId":"c","title":"t","createdAt":1.0,"updatedAt":1.0}"#,
    )
    .unwrap();
    assert!(minimal.messages.is_empty());
    assert_eq!(minimal.summarized_up_to, 0);
}

#[test]
fn test_split_search_keys() {
    // The UI advertises multi-key search credentials separated by ; or ；.
    assert_eq!(
        crate::split_search_keys(Some("key-a; key-b； key-c ;; ")),
        vec!["key-a".to_string(), "key-b".to_string(), "key-c".to_string()]
    );
    assert!(crate::split_search_keys(None).is_empty());
    assert!(crate::split_search_keys(Some("   ")).is_empty());
    assert_eq!(
        crate::split_search_keys(Some("single")),
        vec!["single".to_string()]
    );
}

#[tokio::test]
async fn test_search_with_key_rotation() {
    let item = || crate::SearchResultItem {
        title: "t".to_string(),
        snippet: "s".to_string(),
        link: "https://example.com".to_string(),
        image: None,
        metadata: None,
    };

    // A rejected key rotates to the next one instead of failing the search.
    let items = crate::search_with_key_rotation(
        vec!["rejected".to_string(), "accepted".to_string()],
        |key| async move {
            if key == "accepted" {
                Ok(vec![item()])
            } else {
                Err("API key not valid".to_string())
            }
        },
    )
    .await
    .expect("second key should be used");
    assert_eq!(items.len(), 1);

    // Every key rejected -> the provider's error is surfaced.
    let err = crate::search_with_key_rotation(vec!["a".to_string()], |_key| async move {
        Err::<Vec<crate::SearchResultItem>, String>("quota".to_string())
    })
    .await
    .expect_err("all keys failed");
    assert_eq!(err, "quota");

    // An accepted-but-empty response outranks a later key's error.
    let items = crate::search_with_key_rotation(
        vec!["empty".to_string(), "rejected".to_string()],
        |key| async move {
            if key == "empty" {
                Ok(Vec::new())
            } else {
                Err("boom".to_string())
            }
        },
    )
    .await
    .expect("accepted key wins");
    assert!(items.is_empty());
}

#[test]
fn test_ai_timeouts_allow_reasoning_models() {
    // Reasoning models can think for minutes before the first byte, so the AI
    // request budget must stay well above the old 120 s that killed desktop
    // replies (and distillations) while the browser build succeeded.
    assert!(
        crate::AI_TOTAL_TIMEOUT_SECS >= 300,
        "AI total timeout is {}s — reasoning-model replies need several minutes",
        crate::AI_TOTAL_TIMEOUT_SECS
    );
    assert!(crate::AI_READ_TIMEOUT_SECS >= 60, "per-read guard must still catch stalls");
    assert!(
        crate::AI_READ_TIMEOUT_SECS <= crate::AI_TOTAL_TIMEOUT_SECS,
        "the per-read guard cannot exceed the total budget"
    );
    assert!(crate::AI_CONNECT_TIMEOUT_SECS <= 60, "connects should fail fast");
}

fn make_db_item(id: &str, title: &str) -> crate::models::MediaItem {
    crate::models::MediaItem {
        id: id.to_string(),
        title: title.to_string(),
        director_or_author: String::new(),
        description: String::new(),
        release_date: String::new(),
        kind: "TV Series".to_string(),
        is_ongoing: false,
        latest_update_info: None,
        category: None,
        saved_at: None,
        poster_url: None,
        rating: None,
        cast: None,
        tmdb_id: None,
        tmdb_media_type: None,
        user_progress: None,
        total_episodes: None,
        seasons: None,
        poster_failed_at: None,
        episode_source: None,
        update_conflict: None,
        poster_local_at: None,
        notification_enabled: None,
        last_checked_at: None,
        has_new_update: None,
        user_review: None,
        custom_poster_url: None,
        last_edited_at: None,
        status: None,
        added_at: None,
        user_rating: None,
        parent_collection_id: None,
        is_collection: None,
        is_pinned: None,
        content_lang: None,
    }
}

#[test]
fn test_add_item_for_user_new_items_go_to_front() {
    let path = std::env::temp_dir().join(format!("mediatracker_test_add_new_{}.json", std::process::id()));
    let _ = std::fs::remove_file(&path);
    let db = crate::database::Database::new_at_path(path.clone());

    db.add_item_for_user("alice", make_db_item("a", "Season 1")).unwrap();
    db.add_item_for_user("alice", make_db_item("b", "Season 2")).unwrap();

    let items = db.get_all_for_user("alice").unwrap();
    let ids: Vec<&str> = items.iter().map(|i| i.id.as_str()).collect();
    assert_eq!(ids, vec!["b", "a"], "newly added items must land at the front");

    let _ = std::fs::remove_file(&path);
}

#[test]
fn test_add_item_for_user_resave_keeps_position() {
    let path = std::env::temp_dir().join(format!("mediatracker_test_resave_{}.json", std::process::id()));
    let _ = std::fs::remove_file(&path);
    let db = crate::database::Database::new_at_path(path.clone());

    db.add_item_for_user("alice", make_db_item("a", "Slow Horses")).unwrap();
    db.add_item_for_user("alice", make_db_item("b", "Other show")).unwrap();
    db.add_item_for_user("alice", make_db_item("c", "Third show")).unwrap();

    // Re-saving the oldest item (e.g. a merged season update) is a data-only
    // save: the user's ordering must not be reshuffled. The pre-fix behavior
    // pulled it to the front like a brand-new item.
    let mut updated = make_db_item("a", "Slow Horses S6");
    updated.is_collection = Some(true);
    db.add_item_for_user("alice", updated).unwrap();

    let items = db.get_all_for_user("alice").unwrap();
    let ids: Vec<&str> = items.iter().map(|i| i.id.as_str()).collect();
    assert_eq!(ids, vec!["c", "b", "a"], "re-saving an item must keep its position");
    assert_eq!(items[2].title, "Slow Horses S6", "the save must still update the data");

    let _ = std::fs::remove_file(&path);
}

#[test]
fn test_mcp_tools_list_contains_expected_tools() {
    let list = crate::mcp::build_tools_list();
    let tools = list["tools"].as_array().expect("tools array");
    let names: Vec<&str> = tools.iter().filter_map(|t| t["name"].as_str()).collect();
    for expected in [
        "list_items", "get_item", "add_item", "update_item", "remove_item", "get_stats",
        "get_update_reminders", "list_characters", "chat_with_character",
    ] {
        assert!(names.contains(&expected), "missing MCP tool: {expected}");
    }
    // Every tool must declare a JSON Schema for its inputs.
    for t in tools {
        assert!(t["inputSchema"]["type"].is_string(), "tool {:?} lacks inputSchema", t["name"]);
    }
}

#[test]
fn test_mcp_apply_item_patch_merges_and_freezes_id() {
    let mut item = serde_json::json!({
        "id": "abc",
        "title": "Old Title",
        "description": "keep",
        "userProgress": "S1E3"
    });
    let patch: serde_json::Map<String, serde_json::Value> = serde_json::json!({
        "id": "hacked",
        "title": "New Title",
        "description": null,
        "userProgress": "S2E1"
    })
    .as_object()
    .unwrap()
    .clone();

    crate::mcp::apply_item_patch(&mut item, &patch);

    assert_eq!(item["id"], "abc", "id must not be changeable via patch");
    assert_eq!(item["title"], "New Title");
    assert_eq!(item["userProgress"], "S2E1");
    assert_eq!(item["description"], "keep", "explicit nulls are skipped, not applied");
    assert!(item["lastEditedAt"].is_u64(), "patch must stamp lastEditedAt");
}

#[tokio::test]
async fn test_mcp_http_protocol_roundtrip() {
    use serde_json::json;

    let path = std::env::temp_dir().join(format!("mediatracker_test_mcp_{}.json", std::process::id()));
    let _ = std::fs::remove_file(&path);
    let db = std::sync::Arc::new(crate::database::Database::new_at_path(path.clone()));
    db.set_mcp_config(crate::models::McpConfig { enabled: true, port: 8787, username: "guest".into() }).unwrap();
    db.add_item_for_user("guest", make_db_item("existing-1", "Slow Horses")).unwrap();

    // Update-reminder seeds: A = flagged new update, B = tracked ongoing,
    // C = ongoing but notifications off, D = finished (never a reminder).
    let mut a = make_db_item("rem-a", "Show A");
    a.is_ongoing = true;
    a.has_new_update = Some(true);
    let mut b = make_db_item("rem-b", "Show B");
    b.is_ongoing = true;
    let mut c = make_db_item("rem-c", "Show C");
    c.is_ongoing = true;
    c.notification_enabled = Some(false);
    let d = make_db_item("rem-d", "Show D");
    for item in [a, b, c, d] {
        db.add_item_for_user("guest", item).unwrap();
    }

    // Character seeds for the chat tool.
    let hero = crate::models::DistilledCharacter {
        id: "char-1".into(),
        name: "River Cartwright".into(),
        aliases: vec!["River".into()],
        source_title: "Slow Horses".into(),
        source_media_id: None,
        source_type: Some("TV Series".into()),
        tagline: Some("Lost cause in MI5".into()),
        appearance: None,
        personality: vec!["stubborn".into()],
        mental_models: vec![],
        decision_heuristics: vec![],
        interpersonal: None,
        boundaries: vec![],
        background: None,
        expression: None,
        relationships: vec![],
        quotes: vec![],
        external_views: vec![],
        timeline: vec![],
        corrections: vec![],
        version: 1,
        avatar_url: None,
        greeting: None,
        created_at: 0.0,
        updated_at: 0.0,
    };
    db.upsert_character_for_user("guest", hero).unwrap();

    // Real socket on an OS-assigned port — the same bind/serve path the app
    // uses in production, exercised through an actual HTTP client.
    let chat: std::sync::Arc<crate::mcp::ChatBridge> = std::sync::Arc::new(
        |cid: String, msg: String| -> crate::mcp::ChatFuture {
            Box::pin(async move { Ok(format!("echo:{cid}:{msg}")) })
        },
    );
    let (listener, port) = crate::mcp::bind_listener(0).await.expect("bind");
    let router = crate::mcp::build_router_for_test(db.clone(), Some(chat));
    tokio::spawn(crate::mcp::serve_listener(listener, router));
    let url = format!("http://127.0.0.1:{port}/mcp");
    let client = reqwest::Client::new();

    // initialize echoes the client's protocol version.
    let v: serde_json::Value = client
        .post(&url)
        .json(&json!({
            "jsonrpc": "2.0", "id": 1, "method": "initialize",
            "params": { "protocolVersion": "2025-03-26", "capabilities": {} }
        }))
        .send().await.unwrap()
        .json().await.unwrap();
    assert_eq!(v["result"]["protocolVersion"], "2025-03-26");
    assert_eq!(v["result"]["serverInfo"]["name"], "mediatrove");

    // Notifications (no id) are accepted with 202 and no body.
    let res = client
        .post(&url)
        .json(&json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }))
        .send().await.unwrap();
    assert_eq!(res.status(), reqwest::StatusCode::ACCEPTED);

    let call = |name: &str, args: serde_json::Value| {
        json!({
            "jsonrpc": "2.0", "id": 2, "method": "tools/call",
            "params": { "name": name, "arguments": args }
        })
    };

    // tools/call: list_items returns the seeded item.
    let v: serde_json::Value = client
        .post(&url)
        .json(&call("list_items", json!({ "search": "slow horses" })))
        .send().await.unwrap()
        .json().await.unwrap();
    let text = v["result"]["content"][0]["text"].as_str().unwrap();
    let payload: serde_json::Value = serde_json::from_str(text).unwrap();
    assert_eq!(payload["total"], 1, "search should match the seeded item");

    // tools/call: add_item persists through the shared Database.
    let v: serde_json::Value = client
        .post(&url)
        .json(&call("add_item", json!({
            "title": "Test Movie", "type": "movie", "category": "watched"
        })))
        .send().await.unwrap()
        .json().await.unwrap();
    assert!(v["result"].get("isError").is_none(), "add_item should succeed");
    let items = db.get_all_for_user("guest").unwrap();
    assert_eq!(items.len(), 6, "existing-1 + 4 reminder seeds + the new item");
    let added = items.iter().find(|i| i.title == "Test Movie").expect("item persisted");
    // Type/category inputs are case-insensitive and canonicalized.
    assert_eq!(added.kind, "Movie");
    assert_eq!(added.category.as_deref(), Some("Watched"));

    // get_update_reminders: flagged + tracked ongoing, excluding opted-out
    // and finished works; only_new narrows to the flagged one.
    let parse_text = |v: serde_json::Value| -> serde_json::Value {
        let text = v["result"]["content"][0]["text"].as_str().unwrap().to_string();
        serde_json::from_str(&text).unwrap()
    };
    let v: serde_json::Value = client
        .post(&url)
        .json(&call("get_update_reminders", json!({})))
        .send().await.unwrap()
        .json().await.unwrap();
    let payload = parse_text(v);
    let titles: Vec<&str> = payload["reminders"].as_array().unwrap()
        .iter().map(|r| r["title"].as_str().unwrap()).collect();
    assert_eq!(titles, vec!["Show B", "Show A"], "tracked = flagged(A) + ongoing(B); C opted out, D finished");

    let v: serde_json::Value = client
        .post(&url)
        .json(&call("get_update_reminders", json!({ "only_new": true })))
        .send().await.unwrap()
        .json().await.unwrap();
    let payload = parse_text(v);
    assert_eq!(payload["total"], 1);
    assert_eq!(payload["reminders"][0]["hasNewUpdate"], true);

    // list_characters exposes the distilled persona.
    let v: serde_json::Value = client
        .post(&url)
        .json(&call("list_characters", json!({})))
        .send().await.unwrap()
        .json().await.unwrap();
    let payload = parse_text(v);
    assert_eq!(payload["total"], 1);
    assert_eq!(payload["characters"][0]["name"], "River Cartwright");

    // chat_with_character resolves by alias and returns the bridged reply.
    let v: serde_json::Value = client
        .post(&url)
        .json(&call("chat_with_character", json!({ "character": "river", "message": "hello" })))
        .send().await.unwrap()
        .json().await.unwrap();
    let payload = parse_text(v);
    assert_eq!(payload["character"], "River Cartwright");
    assert_eq!(payload["reply"], "echo:char-1:hello");

    // Unknown character surfaces as an MCP tool error, not a transport one.
    let v: serde_json::Value = client
        .post(&url)
        .json(&call("chat_with_character", json!({ "character": "nobody", "message": "hi" })))
        .send().await.unwrap()
        .json().await.unwrap();
    assert_eq!(v["result"]["isError"], true);

    // GET (SSE stream) is not offered by this stateless server.
    let res = client.get(&url).send().await.unwrap();
    assert_eq!(res.status(), reqwest::StatusCode::METHOD_NOT_ALLOWED);

    let _ = std::fs::remove_file(&path);
}

#[test]
fn test_io_log_append_and_rotate() {
    let dir = std::env::temp_dir().join(format!("mediatrove_io_log_test_{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);

    // Appends accumulate as JSONL lines in the target directory.
    crate::append_io_log_line(&dir, "{\"n\":1}", 10_000).unwrap();
    crate::append_io_log_line(&dir, "{\"n\":2}", 10_000).unwrap();
    let content = std::fs::read_to_string(dir.join("ai_io.jsonl")).unwrap();
    assert_eq!(content.lines().count(), 2);
    assert!(content.contains("{\"n\":1}"));
    assert!(content.contains("{\"n\":2}"));

    // A line that would push the file past the cap rotates it to .1 first,
    // then the fresh file holds only the new line.
    crate::append_io_log_line(&dir, "{\"n\":3}", 10).unwrap();
    let rotated = std::fs::read_to_string(dir.join("ai_io.jsonl.1")).unwrap();
    assert_eq!(rotated.lines().count(), 2);
    let fresh = std::fs::read_to_string(dir.join("ai_io.jsonl")).unwrap();
    assert_eq!(fresh.lines().count(), 1);
    assert!(fresh.contains("{\"n\":3}"));

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn test_mcp_is_local_request_origin_forms() {
    use axum::http::{HeaderMap, HeaderValue};

    fn headers(pairs: &[(&str, &str)]) -> HeaderMap {
        let mut map = HeaderMap::new();
        for (k, v) in pairs {
            map.insert(
                axum::http::HeaderName::from_bytes(k.as_bytes()).unwrap(),
                HeaderValue::from_str(v).unwrap(),
            );
        }
        map
    }

    // Host header (bare authority form) — unchanged behavior.
    assert!(crate::mcp::is_local_request(&headers(&[("Host", "127.0.0.1:8787")])));
    assert!(crate::mcp::is_local_request(&headers(&[("Host", "localhost:8787")])));
    assert!(!crate::mcp::is_local_request(&headers(&[("Host", "evil.example.com")])));

    // Origin arrives as a full URL from browsers: the host, not the scheme,
    // must be extracted. `http://localhost:9999` used to be rejected because
    // the check read the scheme as the host.
    assert!(crate::mcp::is_local_request(&headers(&[
        ("Host", "127.0.0.1:8787"),
        ("Origin", "http://localhost:9999"),
    ])));
    assert!(crate::mcp::is_local_request(&headers(&[
        ("Host", "127.0.0.1:8787"),
        ("Origin", "http://127.0.0.1"),
    ])));
    assert!(!crate::mcp::is_local_request(&headers(&[
        ("Host", "127.0.0.1:8787"),
        ("Origin", "http://evil.com"),
    ])));
    // DNS-rebinding style hostname that merely contains "localhost".
    assert!(!crate::mcp::is_local_request(&headers(&[
        ("Host", "127.0.0.1:8787"),
        ("Origin", "http://localhost.evil.com"),
    ])));
    // The string "null" (sandboxed iframe origin) is not a local authority.
    assert!(!crate::mcp::is_local_request(&headers(&[
        ("Host", "127.0.0.1:8787"),
        ("Origin", "null"),
    ])));
    // Absent headers (non-browser client) stay allowed.
    assert!(crate::mcp::is_local_request(&headers(&[])));
}

#[test]
fn test_sync_select_advertise_ip_filters() {
    use std::net::{IpAddr, Ipv4Addr};

    let lan = IpAddr::V4(Ipv4Addr::new(192, 168, 5, 9));
    let lan2 = IpAddr::V4(Ipv4Addr::new(10, 0, 0, 7));
    let tun = IpAddr::V4(Ipv4Addr::new(198, 18, 0, 1)); // benchmark range
    let loopback = IpAddr::V4(Ipv4Addr::LOCALHOST);
    let link_local = IpAddr::V4(Ipv4Addr::new(169, 254, 1, 2));
    let v6 = IpAddr::V6("fe80::1".parse().unwrap());

    let sel = crate::sync::select_advertise_ip_from;

    // The default-route IP (local_ip) is preferred when it is a real LAN addr.
    assert_eq!(sel(Some(lan), vec![lan, lan2]), Some(lan), "routable local_ip kept");
    // A TUN/loopback/link-local default route falls back to the interfaces.
    assert_eq!(sel(Some(tun), vec![lan, lan2]), Some(lan));
    assert_eq!(sel(Some(loopback), vec![lan, lan2]), Some(lan));
    assert_eq!(sel(Some(link_local), vec![lan2, lan]), Some(lan2), "first candidate wins");
    // Benchmark-range interface candidates are filtered out as well.
    assert_eq!(sel(None, vec![tun, lan]), Some(lan));
    // IPv6 and unroutable candidates never win.
    assert_eq!(sel(None, vec![v6, loopback, link_local, tun]), None);
    assert_eq!(sel(None, vec![]), None, "no candidates, no local_ip -> None");
}

#[tokio::test]
async fn test_mcp_bind_listener_retry_recovers() {
    use std::time::Duration;

    // Port 0 (OS-assigned) always binds on the first attempt.
    let (listener, port) =
        crate::mcp::bind_listener_with_retry(0, 3, Duration::from_millis(10)).await.unwrap();

    // While the port is held, retries are exhausted and the error surfaces.
    assert!(
        crate::mcp::bind_listener_with_retry(port, 2, Duration::from_millis(20)).await.is_err(),
        "binding a held port must fail after exhausting retries"
    );

    // Release and immediately rebind: the retry loop bridges the window where
    // the OS has not fully released the port (the hot-reload race).
    drop(listener);
    let (_rebound, bound_port) =
        crate::mcp::bind_listener_with_retry(port, 10, Duration::from_millis(50)).await.unwrap();
    assert_eq!(bound_port, port);
}

#[test]
fn test_ai_config_serde_defaults_for_legacy_fields() {
    // The frontend migrated googleSearchApiKey/Cx to vertexSearchApiKey and no
    // longer sends the legacy fields; the AIConfig payload must still load.
    let json = serde_json::json!({
        "provider": "deepseek",
        "apiKey": "encrypted-blob",
        "model": "deepseek-flash",
        "baseUrl": "https://api.deepseek.com",
        "maxTokens": 2000,
        "systemPrompt": "p",
        "enableSearch": true,
        "searchProvider": "duckduckgo",
        "serperApiKey": "",
        "yandexSearchApiKey": "",
        "yandexSearchLogin": "",
        "omdbApiKey": "",
        "tmdbApiKey": "",
        "bangumiToken": "",
        "enableTmdb": true,
        "enableBangumi": true,
        "enableNetworking": true,
        "enableTrending": true,
        "trendingPrompt": "t",
        "useSystemProxy": false,
        "proxyProtocol": "http",
        "proxyHost": "",
        "proxyPort": "",
        "proxyUsername": "",
        "proxyPassword": "",
        "authoritativeDomains": {
            "movie_tv": [],
            "book": [],
            "comic": [],
            "music": [],
            "poster": []
        }
    });
    let cfg: crate::models::AIConfig = serde_json::from_value(json).unwrap();
    assert_eq!(cfg.google_search_api_key, "");
    assert_eq!(cfg.google_search_cx, "");
    assert_eq!(cfg.reasoning_effort, "auto", "reasoningEffort keeps its default too");
    // A config saved before the per-flow efforts existed gets their defaults,
    // which match the frontend's: search off, the rest auto.
    assert_eq!(cfg.search_reasoning, "off");
    assert_eq!(cfg.update_reasoning, "auto");
    assert_eq!(cfg.distill_reasoning, "auto");
}

#[test]
fn test_ai_config_keeps_scoped_reasoning_efforts() {
    let json = serde_json::json!({
        "provider": "deepseek",
        "apiKey": "encrypted-blob",
        "model": "deepseek-flash",
        "baseUrl": "https://api.deepseek.com",
        "maxTokens": 2000,
        "systemPrompt": "p",
        "enableSearch": true,
        "searchProvider": "duckduckgo",
        "serperApiKey": "",
        "yandexSearchApiKey": "",
        "yandexSearchLogin": "",
        "omdbApiKey": "",
        "tmdbApiKey": "",
        "bangumiToken": "",
        "enableTmdb": true,
        "enableBangumi": true,
        "enableNetworking": true,
        "reasoningEffort": "high",
        "searchReasoning": "low",
        "updateReasoning": "max",
        "distillReasoning": "off",
        "enableTrending": true,
        "trendingPrompt": "t",
        "useSystemProxy": false,
        "proxyProtocol": "http",
        "proxyHost": "",
        "proxyPort": "",
        "proxyUsername": "",
        "proxyPassword": "",
        "authoritativeDomains": {
            "movie_tv": [],
            "book": [],
            "comic": [],
            "music": [],
            "poster": []
        }
    });
    let cfg: crate::models::AIConfig = serde_json::from_value(json).unwrap();
    assert_eq!(cfg.search_reasoning, "low");
    assert_eq!(cfg.update_reasoning, "max");
    assert_eq!(cfg.distill_reasoning, "off");
    // ...and they are still there in the config the frontend reads back.
    let saved = serde_json::to_value(&cfg).unwrap();
    assert_eq!(saved["searchReasoning"], "low");
    assert_eq!(saved["updateReasoning"], "max");
    assert_eq!(saved["distillReasoning"], "off");
}

#[test]
fn test_crypto_profile_roundtrip() {
    let key = crate::crypto::derive_key("TEST-CODE-123");
    let profile = serde_json::json!({
        "characters": [{"id": "c1", "name": "Hero", "version": 2}],
        "chatSessions": [],
        "aiConfig": {"apiKey": "encrypted-blob"},
        "themeConfig": null,
    });

    let encoded = crate::crypto::encrypt_profile(&key, &profile).unwrap();
    // Wire format: hex(nonce || ciphertext), no plaintext anywhere.
    assert!(!encoded.contains("Hero"), "ciphertext must not leak plaintext");
    assert!(hex::decode(&encoded).is_ok());

    let decoded = crate::crypto::decrypt_profile(&key, &encoded).unwrap();
    assert_eq!(decoded, profile, "roundtrip must restore the profile");

    // Wrong pairing code (different key) must fail the GCM tag check.
    let wrong = crate::crypto::derive_key("OTHER-CODE");
    assert!(crate::crypto::decrypt_profile(&wrong, &encoded).is_err());

    // Tampered ciphertext must fail too.
    let mut tampered = encoded.clone();
    let last = tampered.pop().unwrap();
    tampered.push(if last == '0' { '1' } else { '0' });
    assert!(crate::crypto::decrypt_profile(&key, &tampered).is_err());
}

#[test]
fn test_merge_characters_version_wins() {
    let path = std::env::temp_dir().join(format!("mediatrove_test_merge_char_{}.json", std::process::id()));
    let _ = std::fs::remove_file(&path);
    let db = crate::database::Database::new_at_path(path.clone());

    let make = |id: &str, version: u32, tagline: &str| crate::models::DistilledCharacter {
        id: id.into(),
        name: "Test Pilot".into(),
        aliases: vec![],
        source_title: "Test".into(),
        source_media_id: None,
        source_type: None,
        tagline: Some(tagline.into()),
        appearance: None,
        personality: vec![],
        mental_models: vec![],
        decision_heuristics: vec![],
        interpersonal: None,
        boundaries: vec![],
        background: None,
        expression: None,
        relationships: vec![],
        quotes: vec![],
        external_views: vec![],
        timeline: vec![],
        corrections: vec![],
        version,
        avatar_url: None,
        greeting: None,
        created_at: 0.0,
        updated_at: 0.0,
    };

    db.merge_characters_for_user("u", vec![make("c1", 3, "newer remote")]).unwrap();
    // Same version: local copy untouched. Lower version: ignored.
    db.merge_characters_for_user("u", vec![make("c1", 3, "same version"), make("c1", 1, "older")]).unwrap();
    let chars = db.get_characters_for_user("u").unwrap();
    assert_eq!(chars.len(), 1);
    assert_eq!(chars[0].version, 3);
    assert_eq!(chars[0].tagline.as_deref(), Some("newer remote"));

    // Higher version replaces.
    db.merge_characters_for_user("u", vec![make("c1", 4, "newest")]).unwrap();
    let chars = db.get_characters_for_user("u").unwrap();
    assert_eq!(chars[0].version, 4);
    assert_eq!(chars[0].tagline.as_deref(), Some("newest"));

    let _ = std::fs::remove_file(&path);
}

#[test]
fn test_merge_chat_sessions_newer_wins() {
    let path = std::env::temp_dir().join(format!("mediatrove_test_merge_sess_{}.json", std::process::id()));
    let _ = std::fs::remove_file(&path);
    let db = crate::database::Database::new_at_path(path.clone());

    let make = |id: &str, updated: f64, summary: Option<&str>| crate::models::ChatSession {
        id: id.into(),
        character_id: "c1".into(),
        title: "Session".into(),
        messages: vec![],
        summary: summary.map(str::to_string),
        summarized_up_to: 0,
        created_at: 0.0,
        updated_at: updated,
    };

    db.merge_chat_sessions_for_user("u", vec![make("s1", 100.0, Some("older"))]).unwrap();
    // Older incoming session must not clobber the local newer one.
    db.merge_chat_sessions_for_user("u", vec![make("s1", 50.0, Some("much older"))]).unwrap();
    let sessions = db.get_chat_sessions_for_user("u").unwrap();
    assert_eq!(sessions.len(), 1);
    assert_eq!(sessions[0].summary.as_deref(), Some("older"));

    // Newer incoming session replaces.
    db.merge_chat_sessions_for_user("u", vec![make("s1", 200.0, Some("newest"))]).unwrap();
    // Unknown id is added.
    db.merge_chat_sessions_for_user("u", vec![make("s2", 10.0, None)]).unwrap();
    let sessions = db.get_chat_sessions_for_user("u").unwrap();
    assert_eq!(sessions.len(), 2);
    let s1 = sessions.iter().find(|s| s.id == "s1").unwrap();
    assert_eq!(s1.summary.as_deref(), Some("newest"));

    let _ = std::fs::remove_file(&path);
}

#[test]
fn test_pair_code_consume_expiry() {
    use crate::sync::{consume_pair_code_at, PairCode};
    use std::collections::HashMap;

    let now: u64 = 1_000;
    let mut map = HashMap::new();
    map.insert("123456".to_string(), PairCode { username: "alice".into(), expires_at: now + 100 });
    map.insert("000000".to_string(), PairCode { username: "bob".into(), expires_at: now + 200 });

    // Expired entries are pruned on lookup and cannot be redeemed.
    map.get_mut("123456").unwrap().expires_at = now;
    assert_eq!(consume_pair_code_at(&mut map, "123456", now), None);

    // Valid code is redeemed exactly once, then gone.
    assert_eq!(consume_pair_code_at(&mut map, "000000", now).as_deref(), Some("bob"));
    assert_eq!(consume_pair_code_at(&mut map, "000000", now), None);
    assert!(map.is_empty());

    // Unknown codes fail without side effects.
    assert_eq!(consume_pair_code_at(&mut map, "999999", now), None);
}

#[test]
fn test_update_user_password() {
    use argon2::{Argon2, PasswordHash, PasswordHasher, PasswordVerifier};

    let path = std::env::temp_dir().join(format!("mediatrove_test_reset_pw_{}.json", std::process::id()));
    let _ = std::fs::remove_file(&path);
    let db = crate::database::Database::new_at_path(path.clone());

    db.add_user(crate::models::UserRecord {
        username: "alice".into(),
        password_hash: "$argon2id$v=19$m=19456,t=2,p=1$fake$fakeoldhash".into(),
        created_at: 0,
    }).unwrap();

    // Unknown user is rejected.
    assert_eq!(db.update_user_password("ghost", "h".into()).unwrap_err(), "USER_NOT_FOUND");

    // Reset replaces the hash in place.
    let salt = argon2::password_hash::SaltString::generate(&mut argon2::password_hash::rand_core::OsRng);
    let new_hash = Argon2::default().hash_password(b"newpass123", &salt).unwrap().to_string();
    db.update_user_password("alice", new_hash.clone()).unwrap();

    let record = db.find_user("alice").unwrap();
    let parsed = PasswordHash::new(&record.password_hash).unwrap();
    assert!(Argon2::default().verify_password(b"newpass123", &parsed).is_ok());
    assert!(Argon2::default().verify_password(b"oldpass", &parsed).is_err());

    let _ = std::fs::remove_file(&path);
}

#[test]
fn test_should_overwrite_poster() {
    use crate::database::should_overwrite_poster;
    // Nothing cached locally: always take the peer's artwork.
    assert!(should_overwrite_poster(None, Some(100), false));
    assert!(should_overwrite_poster(Some(200), Some(100), false));
    assert!(should_overwrite_poster(None, None, false));
    // Local file exists: overwrite only when the peer cached strictly later.
    assert!(should_overwrite_poster(Some(100), Some(200), true));
    assert!(!should_overwrite_poster(Some(200), Some(100), true));
    assert!(!should_overwrite_poster(Some(200), Some(200), true));
    // Local without a timestamp: any peer timestamp wins.
    assert!(should_overwrite_poster(None, Some(1), true));
    // Legacy peer without timestamps: keep the old always-overwrite behavior.
    assert!(should_overwrite_poster(Some(200), None, true));
}

// --- DuckDuckGo HTML endpoint circuit ---

/// A tiny HTTP/1.1 server for the DuckDuckGo tests: answers each path with a
/// scripted (status, content type, body) and records every request line, so a
/// test can assert which endpoint was or was not asked.
async fn spawn_scripted_http_server(
    routes: Vec<(&'static str, u16, &'static str, &'static str)>,
) -> (String, std::sync::Arc<std::sync::Mutex<Vec<String>>>) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let hits = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let recorded = hits.clone();
    tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            let routes = routes.clone();
            let hits = recorded.clone();
            tokio::spawn(async move {
                let mut request = Vec::new();
                let mut chunk = [0u8; 2048];
                loop {
                    let n = match socket.read(&mut chunk).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => n,
                    };
                    request.extend_from_slice(&chunk[..n]);
                    if request.windows(4).any(|w| w == b"\r\n\r\n") {
                        break;
                    }
                }
                let head = String::from_utf8_lossy(&request).to_string();
                let line = head.lines().next().unwrap_or("").to_string();
                hits.lock().unwrap().push(line.clone());
                let path = line.split_whitespace().nth(1).unwrap_or("").to_string();
                let (status, content_type, body) = routes
                    .iter()
                    .find(|(prefix, _, _, _)| path.starts_with(prefix))
                    .map(|(_, status, content_type, body)| (*status, *content_type, *body))
                    .unwrap_or((404, "text/plain", "not found"));
                let reason = match status {
                    200 => "OK",
                    202 => "Accepted",
                    404 => "Not Found",
                    _ => "Error",
                };
                let response = format!(
                    "HTTP/1.1 {} {}\r\nContent-Type: {}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    status,
                    reason,
                    content_type,
                    body.len(),
                    body
                );
                let _ = socket.write_all(response.as_bytes()).await;
                let _ = socket.shutdown().await;
            });
        }
    });
    (format!("http://{addr}"), hits)
}

fn ddg_test_client() -> reqwest::Client {
    // Straight to the local server, never through a proxy set up on the machine.
    reqwest::Client::builder().no_proxy().build().unwrap()
}

fn ddg_test_endpoints(base: &str) -> crate::DdgEndpoints {
    crate::DdgEndpoints {
        ia: format!("{base}/ia?q="),
        ia_tail: String::new(),
        html: format!("{base}/html?q="),
    }
}

fn ddg_hits(hits: &std::sync::Arc<std::sync::Mutex<Vec<String>>>, path: &str) -> usize {
    hits.lock()
        .unwrap()
        .iter()
        .filter(|l| l.contains(path))
        .count()
}

const DDG_IA_EMPTY: &str =
    r#"{"Heading":"","AbstractText":"","AbstractURL":"","RelatedTopics":[]}"#;
const DDG_IA_ABOUT_INCEPTION: &str = r#"{"Heading":"Inception","AbstractText":"A 2010 science fiction film written and directed by Christopher Nolan.","AbstractURL":"https://en.wikipedia.org/wiki/Inception","RelatedTopics":[{"Text":"Christopher Nolan","FirstURL":"https://en.wikipedia.org/wiki/Christopher_Nolan"}]}"#;
const DDG_CHALLENGE_PAGE: &str = "<html><body>Unfortunately, bots use DuckDuckGo too. Please complete the following challenge.</body></html>";
const DDG_HTML_TWO_RESULTS: &str = r#"<html><body>
<div class="result"><a class="result__a" href="https://en.wikipedia.org/wiki/Inception">Inception - Wikipedia</a><a class="result__snippet">2010 science fiction film</a></div>
<div class="result"><a class="result__a" href="https://www.imdb.com/title/tt1375666/">Inception (2010) - IMDb</a><a class="result__snippet">Directed by Christopher Nolan</a></div>
</body></html>"#;

#[test]
fn test_is_bot_challenge_status() {
    use reqwest::StatusCode;
    assert!(
        crate::is_bot_challenge(StatusCode::ACCEPTED),
        "202 is the challenge page"
    );
    assert!(crate::is_bot_challenge(StatusCode::FORBIDDEN));
    for ok in [
        StatusCode::OK,
        StatusCode::MOVED_PERMANENTLY,
        StatusCode::TOO_MANY_REQUESTS,
        StatusCode::INTERNAL_SERVER_ERROR,
    ] {
        assert!(
            !crate::is_bot_challenge(ok),
            "{ok} is not the bot challenge"
        );
    }
}

#[test]
fn test_ddg_html_circuit_opens_then_lets_one_probe_through() {
    use crate::{DdgHtmlCircuit, DDG_HTML_COOLDOWN_MS};
    let mut circuit = DdgHtmlCircuit::default();
    assert!(
        !circuit.is_open(5_000),
        "closed until an endpoint answers with the challenge"
    );

    circuit.trip(5_000);
    assert!(circuit.is_open(5_000));
    assert!(
        circuit.is_open(5_000 + DDG_HTML_COOLDOWN_MS - 1),
        "skipped for the whole cool-down"
    );
    assert!(
        !circuit.is_open(5_000 + DDG_HTML_COOLDOWN_MS),
        "then a probe is allowed"
    );

    // A probe that is challenged again restarts the cool-down from that moment.
    circuit.trip(5_000 + DDG_HTML_COOLDOWN_MS);
    assert!(circuit.is_open(5_000 + 2 * DDG_HTML_COOLDOWN_MS - 1));
    assert!(!circuit.is_open(5_000 + 2 * DDG_HTML_COOLDOWN_MS));
}

#[tokio::test]
async fn test_duckduckgo_challenge_skips_html_until_the_cooldown_passes() {
    use crate::{duckduckgo_search_at, DdgEndpoints, DdgHtmlCircuit};
    let (base, hits) = spawn_scripted_http_server(vec![
        ("/ia", 200, "application/json", DDG_IA_EMPTY),
        ("/html", 202, "text/html", DDG_CHALLENGE_PAGE),
    ])
    .await;
    let endpoints: DdgEndpoints = ddg_test_endpoints(&base);
    let client = ddg_test_client();
    let circuit = std::sync::Mutex::new(DdgHtmlCircuit::default());
    let start = 1_000_000u64;

    let first =
        duckduckgo_search_at(&client, "some long-tail query", &endpoints, &circuit, start).await;
    let err = first.expect_err(
        "no Instant Answer and a challenged HTML endpoint must be reported, not cached as empty",
    );
    assert!(err.to_string().contains("rate-limited"), "{err}");
    assert_eq!(ddg_hits(&hits, "/html"), 1);

    // Every call inside the cool-down asks Instant Answer only.
    for offset in [10u64, 20_000, crate::DDG_HTML_COOLDOWN_MS - 1] {
        let again = duckduckgo_search_at(
            &client,
            "another query",
            &endpoints,
            &circuit,
            start + offset,
        )
        .await;
        assert!(again
            .expect_err("still cooling down")
            .to_string()
            .contains("rate-limited"));
    }
    assert_eq!(
        ddg_hits(&hits, "/html"),
        1,
        "the HTML endpoint must not be asked while it is blocking"
    );
    assert_eq!(
        ddg_hits(&hits, "/ia"),
        4,
        "Instant Answer is a separate endpoint and keeps being asked"
    );

    // Once the cool-down has passed the endpoint is probed again.
    let probe = duckduckgo_search_at(
        &client,
        "another query",
        &endpoints,
        &circuit,
        start + crate::DDG_HTML_COOLDOWN_MS,
    )
    .await;
    assert!(probe
        .expect_err("the probe is challenged too")
        .to_string()
        .contains("rate-limited"));
    assert_eq!(ddg_hits(&hits, "/html"), 2);
}

#[tokio::test]
async fn test_duckduckgo_keeps_instant_answer_results_while_html_is_blocked() {
    use crate::{duckduckgo_search_at, DdgHtmlCircuit};
    let (base, hits) = spawn_scripted_http_server(vec![
        ("/ia", 200, "application/json", DDG_IA_ABOUT_INCEPTION),
        ("/html", 202, "text/html", DDG_CHALLENGE_PAGE),
    ])
    .await;
    let endpoints = ddg_test_endpoints(&base);
    let client = ddg_test_client();
    let circuit = std::sync::Mutex::new(DdgHtmlCircuit::default());
    let now = 2_000_000u64;

    // A "site:" query needs the HTML endpoint even when Instant Answer answered.
    let first = duckduckgo_search_at(
        &client,
        "site:imdb.com Inception",
        &endpoints,
        &circuit,
        now,
    )
    .await;
    let items =
        first.expect("Instant Answer results stand on their own when the HTML endpoint fails");
    assert_eq!(items.len(), 2, "abstract + one related topic");
    assert_eq!(items[0].link, "https://en.wikipedia.org/wiki/Inception");
    assert!(
        circuit.lock().unwrap().is_open(now),
        "the challenge opened the circuit"
    );

    let second = duckduckgo_search_at(
        &client,
        "site:imdb.com Inception",
        &endpoints,
        &circuit,
        now + 1_000,
    )
    .await;
    let items = second.expect("still the Instant Answer results, not an error");
    assert_eq!(items.len(), 2);
    assert_eq!(
        ddg_hits(&hits, "/html"),
        1,
        "the blocked endpoint is left alone"
    );
}

#[tokio::test]
async fn test_duckduckgo_healthy_endpoints_behave_as_before() {
    use crate::{duckduckgo_search_at, DdgHtmlCircuit};
    let (base, hits) = spawn_scripted_http_server(vec![
        ("/ia", 200, "application/json", DDG_IA_ABOUT_INCEPTION),
        ("/html", 200, "text/html", DDG_HTML_TWO_RESULTS),
    ])
    .await;
    let endpoints = ddg_test_endpoints(&base);
    let client = ddg_test_client();
    let circuit = std::sync::Mutex::new(DdgHtmlCircuit::default());
    let now = 3_000_000u64;

    // Instant Answer answered and the query has no "site:": no HTML request.
    let items = duckduckgo_search_at(&client, "Inception", &endpoints, &circuit, now)
        .await
        .unwrap();
    assert_eq!(items.len(), 2);
    assert_eq!(ddg_hits(&hits, "/ia"), 1);
    assert_eq!(ddg_hits(&hits, "/html"), 0);

    // "site:" asks the HTML endpoint and merges its results after Instant
    // Answer's, without duplicating a link.
    let merged = duckduckgo_search_at(
        &client,
        "site:imdb.com Inception",
        &endpoints,
        &circuit,
        now,
    )
    .await
    .unwrap();
    let links: Vec<&str> = merged.iter().map(|i| i.link.as_str()).collect();
    assert_eq!(
        links,
        vec![
            "https://en.wikipedia.org/wiki/Inception",
            "https://en.wikipedia.org/wiki/Christopher_Nolan",
            "https://www.imdb.com/title/tt1375666/",
        ]
    );
    assert!(
        !circuit.lock().unwrap().is_open(now),
        "a healthy endpoint never opens the circuit"
    );
}

#[tokio::test]
async fn test_duckduckgo_other_html_failure_is_still_an_empty_result() {
    use crate::{duckduckgo_search_at, DdgHtmlCircuit};
    let (base, hits) = spawn_scripted_http_server(vec![
        ("/ia", 200, "application/json", DDG_IA_EMPTY),
        ("/html", 500, "text/html", "server error page"),
    ])
    .await;
    let endpoints = ddg_test_endpoints(&base);
    let client = ddg_test_client();
    let circuit = std::sync::Mutex::new(DdgHtmlCircuit::default());

    // Only the bot challenge is treated as rate limiting; any other failure
    // keeps yielding an empty list, as it always did.
    let items = duckduckgo_search_at(&client, "some query", &endpoints, &circuit, 4_000_000)
        .await
        .unwrap();
    assert!(items.is_empty());
    assert!(!circuit.lock().unwrap().is_open(4_000_000));
    let again = duckduckgo_search_at(&client, "some query", &endpoints, &circuit, 4_001_000)
        .await
        .unwrap();
    assert!(again.is_empty());
    assert_eq!(
        ddg_hits(&hits, "/html"),
        2,
        "a plain failure does not stop later requests"
    );
}

#[test]
fn test_proxy_config_key_follows_the_configured_proxy() {
    use crate::proxy_config_key;
    assert_eq!(
        proxy_config_key(Some("http://127.0.0.1:7897"), Some(true)),
        Some("custom:http://127.0.0.1:7897".to_string()),
        "a custom proxy wins over the system setting"
    );
    assert_eq!(
        proxy_config_key(Some("socks5://127.0.0.1:1080"), None),
        Some("custom:socks5://127.0.0.1:1080".to_string())
    );
    assert_eq!(
        proxy_config_key(None, None),
        None,
        "no proxy and system proxy off: nothing to build"
    );
    assert_eq!(
        proxy_config_key(Some(""), Some(false)),
        None,
        "an empty custom proxy is no proxy"
    );
    // System proxy on without a custom proxy depends on the environment and
    // the OS setting; it must produce a key, and the same inputs twice must
    // produce the same key.
    let a = proxy_config_key(None, Some(true));
    let b = proxy_config_key(None, Some(true));
    assert!(a.is_some());
    assert_eq!(a, b);
}

#[test]
fn test_cached_or_insert_builds_once_and_retries_failed_builds() {
    use crate::cached_or_insert;
    let mut cache = std::collections::HashMap::new();
    let mut builds = 0;

    let first = cached_or_insert(&mut cache, "custom:a", || {
        builds += 1;
        Some("client-a".to_string())
    });
    let second = cached_or_insert(&mut cache, "custom:a", || {
        builds += 1;
        Some("client-a-rebuilt".to_string())
    });
    assert_eq!(first.as_deref(), Some("client-a"));
    assert_eq!(
        second.as_deref(),
        Some("client-a"),
        "the same configuration reuses what was built"
    );
    assert_eq!(builds, 1);

    assert!(cached_or_insert(&mut cache, "custom:broken", || {
        builds += 1;
        None::<String>
    })
    .is_none());
    assert!(
        cached_or_insert(&mut cache, "custom:broken", || {
            builds += 1;
            Some("late-success".to_string())
        })
        .is_some(),
        "a configuration that failed to build is retried next time, not remembered as missing"
    );
    assert_eq!(builds, 3);
    assert_eq!(cache.len(), 2);
}

// --- DeepSeek Search API: one bounded attempt, one retry ---

/// An HTTP/1.1 server answering each accepted connection with the next
/// scripted reply: a complete response, or headers plus a partial body that
/// then stalls (the way the Search API occasionally hangs after sending its
/// headers). Records every request line.
async fn spawn_sequential_http_server(
    replies: Vec<(u16, &'static str, &'static str, bool)>,
) -> (String, std::sync::Arc<std::sync::Mutex<Vec<String>>>) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let hits = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let recorded = hits.clone();
    let replies = std::sync::Arc::new(std::sync::Mutex::new(replies.into_iter()));
    tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            let hits = recorded.clone();
            let next = replies.lock().unwrap().next();
            tokio::spawn(async move {
                let mut request = Vec::new();
                let mut chunk = [0u8; 4096];
                loop {
                    let n = match socket.read(&mut chunk).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => n,
                    };
                    request.extend_from_slice(&chunk[..n]);
                    if request.windows(4).any(|w| w == b"\r\n\r\n") {
                        break;
                    }
                }
                let head = String::from_utf8_lossy(&request).to_string();
                hits.lock()
                    .unwrap()
                    .push(head.lines().next().unwrap_or("").to_string());
                let Some((status, content_type, body, stall)) = next else {
                    return;
                };
                let reason = match status {
                    200 => "OK",
                    402 => "Payment Required",
                    429 => "Too Many Requests",
                    500 => "Internal Server Error",
                    _ => "Error",
                };
                // A stalled reply announces more body than it ever sends.
                let length = if stall { body.len() + 200 } else { body.len() };
                let response = format!(
                    "HTTP/1.1 {} {}\r\nContent-Type: {}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    status, reason, content_type, length, body
                );
                let _ = socket.write_all(response.as_bytes()).await;
                if stall {
                    tokio::time::sleep(std::time::Duration::from_secs(10)).await;
                }
                let _ = socket.shutdown().await;
            });
        }
    });
    (format!("http://{addr}/v1/tools/search"), hits)
}

const DEEPSEEK_SEARCH_OK: &str = r#"{"results":[{"title":"Inception","url":"https://example.com/inception","snippet":"A 2010 film","summary":"longer text"},{"title":"","url":"","snippet":"dropped"}]}"#;

#[tokio::test]
async fn test_deepseek_search_parses_results() {
    let (url, hits) =
        spawn_sequential_http_server(vec![(200, "application/json", DEEPSEEK_SEARCH_OK, false)])
            .await;
    let items = crate::deepseek_search_with(
        &ddg_test_client(),
        &url,
        "inception",
        "k",
        None,
        std::time::Duration::from_secs(5),
    )
    .await
    .unwrap();
    assert_eq!(items.len(), 1, "items without title and url are dropped");
    assert_eq!(items[0].title, "Inception");
    assert_eq!(items[0].link, "https://example.com/inception");
    assert_eq!(items[0].snippet, "A 2010 film");
    assert_eq!(hits.lock().unwrap().len(), 1);
}

const DEEPSEEK_IMAGE_SEARCH_OK: &str = r#"{"type":"text_to_image","results":[{"image":{"originurl":"https://img.example.com/poster.jpg","image_alt":"Example poster","url":"https://image.deepseek.com/proxy/abc","thumbnail_url":"https://image.deepseek.com/proxy/abc-thumb"},"rerank_score":2.2,"title":"Example Poster","url":"https://example.com/posters/example","snippet":"A poster","summary":"longer","content":[],"site_name":"Example","site_icon":null,"date":null,"authority":2}]}"#;

#[tokio::test]
async fn test_deepseek_image_search_parses_image_results() {
    let (url, hits) =
        spawn_sequential_http_server(vec![(200, "application/json", DEEPSEEK_IMAGE_SEARCH_OK, false)])
            .await;
    let items = crate::deepseek_search_with(
        &ddg_test_client(),
        &url,
        "example poster",
        "k",
        Some("image"),
        std::time::Duration::from_secs(5),
    )
    .await
    .unwrap();
    assert_eq!(items.len(), 1);
    // The hosted proxy URL is preferred: it works in an <img> tag without an
    // API key; the origin URL stays in metadata for diagnostics/repair.
    assert_eq!(items[0].image.as_deref(), Some("https://image.deepseek.com/proxy/abc"));
    assert_eq!(items[0].link, "https://example.com/posters/example");
    assert_eq!(hits.lock().unwrap().len(), 1);
}

#[test]
fn test_parse_bing_images_extracts_result_metadata() {
    let html = r#"<div><a class="iusc" m="{&quot;murl&quot;:&quot;https://img.example.com/poster.jpg&quot;,&quot;turl&quot;:&quot;https://tse1.mm.bing.net/th?id=abc&quot;,&quot;purl&quot;:&quot;https://example.com/page&quot;,&quot;t&quot;:&quot;Example Poster&quot;,&quot;desc&quot;:&quot;A poster&quot;}">x</a><a class="iusc" m="{&quot;murl&quot;:&quot;&quot;,&quot;turl&quot;:&quot;https://tse1.mm.bing.net/th?id=def&quot;}">y</a></div>"#;
    let items = crate::parse_bing_images(html);
    assert_eq!(items.len(), 2);
    assert_eq!(items[0].image.as_deref(), Some("https://img.example.com/poster.jpg"));
    assert_eq!(items[0].link, "https://example.com/page");
    assert_eq!(items[0].title, "Example Poster");
    // A missing murl falls back to the thumbnail URL.
    assert_eq!(items[1].image.as_deref(), Some("https://tse1.mm.bing.net/th?id=def"));
}

#[tokio::test]
async fn test_deepseek_search_retries_a_body_that_stalls_after_the_headers() {
    // First connection: headers and the start of a body, then silence (the
    // hang seen live, where the body only ended at the 120 s read timeout).
    // Second connection: a normal answer.
    let (url, hits) = spawn_sequential_http_server(vec![
        (
            200,
            "application/json",
            r#"{"results":[{"title":"half"#,
            true,
        ),
        (200, "application/json", DEEPSEEK_SEARCH_OK, false),
    ])
    .await;
    let started = std::time::Instant::now();
    let items = crate::deepseek_search_with(
        &ddg_test_client(),
        &url,
        "inception",
        "k",
        None,
        std::time::Duration::from_millis(300),
    )
    .await
    .unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(
        hits.lock().unwrap().len(),
        2,
        "the stalled attempt is retried once on a fresh request"
    );
    assert!(
        started.elapsed() < std::time::Duration::from_secs(3),
        "the stalled body must not be waited out"
    );
}

#[tokio::test]
async fn test_deepseek_search_gives_up_after_two_stalled_attempts() {
    let (url, hits) = spawn_sequential_http_server(vec![
        (200, "application/json", r#"{"results":["#, true),
        (200, "application/json", r#"{"results":["#, true),
    ])
    .await;
    let started = std::time::Instant::now();
    let err = crate::deepseek_search_with(
        &ddg_test_client(),
        &url,
        "inception",
        "k",
        None,
        std::time::Duration::from_millis(300),
    )
    .await
    .expect_err("two stalled attempts must fail");
    assert!(err.to_string().contains("timed out"), "{err}");
    assert_eq!(hits.lock().unwrap().len(), 2);
    assert!(started.elapsed() < std::time::Duration::from_secs(3));
}

#[tokio::test]
async fn test_deepseek_search_does_not_retry_a_rejected_request() {
    // 402 (no balance) and 429 (quota) are answers, not glitches.
    for (status, expected) in [
        (402u16, "DeepSeek Search API Error (402 Payment Required)"),
        (429, "Quota Exceeded"),
    ] {
        let (url, hits) = spawn_sequential_http_server(vec![(
            status,
            "application/json",
            r#"{"error":{"message":"rejected"}}"#,
            false,
        )])
        .await;
        let err = crate::deepseek_search_with(
            &ddg_test_client(),
            &url,
            "inception",
            "k",
            None,
            std::time::Duration::from_secs(5),
        )
        .await
        .expect_err("a rejected request must fail");
        assert!(err.to_string().contains(expected), "{err}");
        assert_eq!(
            hits.lock().unwrap().len(),
            1,
            "status {status} must not be retried"
        );
    }
}

#[tokio::test]
async fn test_deepseek_search_retries_a_server_error() {
    let (url, hits) = spawn_sequential_http_server(vec![
        (500, "text/plain", "oops", false),
        (200, "application/json", DEEPSEEK_SEARCH_OK, false),
    ])
    .await;
    let items = crate::deepseek_search_with(
        &ddg_test_client(),
        &url,
        "inception",
        "k",
        None,
        std::time::Duration::from_secs(5),
    )
    .await
    .unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(hits.lock().unwrap().len(), 2);
}

