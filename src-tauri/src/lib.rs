use tauri::{command, AppHandle, State, Manager, Emitter};
use std::sync::Arc;
use std::sync::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use reqwest::Client;
use std::collections::HashMap;
use std::error::Error;
use database::{sniff_mime, Database};
use models::{MediaItem, DistilledCharacter, ChatSession, UserPublic, UserRecord, AIConfig, ThemeConfig};
use quick_xml::events::Event;
use quick_xml::Reader;

#[cfg(test)]
mod tests;
use std::time::Duration;
use tokio::sync::RwLock;
#[cfg(target_os = "windows")]
use winreg::{enums::HKEY_CURRENT_USER, RegKey};
use scraper::{Html, Selector};
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine as _;

mod models;
mod database;
mod sync;
mod mcp;
mod crypto;
use mcp::McpState;

const SEARCH_CACHE_TTL_MS: u64 = 2 * 60 * 60 * 1000;
const SEARCH_CACHE_MAX_ENTRIES: usize = 512;
const BROWSER_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

#[derive(Clone)]
struct SearchCacheEntry {
    ts_ms: u64,
    payload: String,
}

fn search_cache_ttl_ms(payload: &str) -> u64 {
    // Empty result sets expire quickly so a transient provider outage (or a
    // query that legitimately has no hits) is retried soon instead of being
    // pinned for the full TTL.
    const EMPTY_TTL_MS: u64 = 5 * 60 * 1000;
    let is_empty = serde_json::from_str::<Vec<serde_json::Value>>(payload)
        .map(|v| v.is_empty())
        .unwrap_or(false);
    if is_empty {
        EMPTY_TTL_MS
    } else {
        SEARCH_CACHE_TTL_MS
    }
}

struct AppState {
    proxy_client: Client,  // For Google/Serper/Images (Needs Proxy)
    direct_client: Client, // For Moonshot/Domestic APIs (No Proxy)
    search_cache: RwLock<HashMap<String, SearchCacheEntry>>,
    // HTTP clients built for a proxy configuration, kept for reuse so
    // successive requests share pooled connections instead of handshaking again.
    route_clients: RwLock<HashMap<String, Client>>,
    // DuckDuckGo's HTML endpoint stops answering this IP for minutes once it
    // shows a bot challenge; see DDG_HTML_COOLDOWN_MS.
    ddg_html: Mutex<DdgHtmlCircuit>,
}

#[derive(Debug, Serialize, Deserialize)]
struct SearchConfig {
    provider: String,
    api_key: Option<String>,
    cx: Option<String>, // legacy Custom Search engine id (no longer used; kept so old saved configs still deserialize)
    user: Option<String>,
    project: Option<String>,  // Vertex AI Search: GCP project id
    engine: Option<String>,   // Vertex AI Search: engine (app) id
    location: Option<String>, // Vertex AI Search: global | eu | us
    search_type: Option<String>, // "text" or "image"
    proxy_url: Option<String>,
    use_system_proxy: Option<bool>,
}

#[derive(Debug, Serialize, Deserialize)]
struct AIChatConfig {
    model: Option<String>,
    #[serde(rename = "baseURL")]
    base_url: Option<String>,
    #[serde(rename = "apiKey")]
    api_key: Option<String>,
    proxy_url: Option<String>,
    use_system_proxy: Option<bool>,
}

#[derive(Debug, Serialize, Deserialize)]
struct ProxyTestConfig {
    url: Option<String>,
    proxy_url: Option<String>,
    use_system_proxy: Option<bool>,
}

#[derive(Debug, Serialize, Deserialize)]
struct SearchResultItem {
    title: String,
    snippet: String,
    link: String,
    image: Option<String>,
    metadata: Option<Value>, // Extra metadata (e.g. pagemap from Google)
}

#[derive(Debug, Serialize, Deserialize)]
struct FetchPageConfig {
    proxy_url: Option<String>,
    use_system_proxy: Option<bool>,
}

/// AI request budget. Reasoning models (MiMo, Kimi K3, DeepSeek V4 …) can think
/// for minutes before the first token, and a reply or a character distillation
/// used to be killed at 120 s on the desktop while the browser build (OpenAI
/// SDK, 10 min default) succeeded — hence "获取回复失败" only in the app.
/// Connect and per-read stalls still fail fast; the total cap matches the SDK.
/// Interactive flows (media-card refresh, dashboard sweep) bound their WAIT on
/// the frontend instead of shortening this: killing the request here would
/// regress the very "获取回复失败" bug the large cap fixed.
const AI_CONNECT_TIMEOUT_SECS: u64 = 20;
const AI_READ_TIMEOUT_SECS: u64 = 120;
const AI_TOTAL_TIMEOUT_SECS: u64 = 600;

/// Identifies the proxy configuration `client_with_proxy` builds for these
/// settings, so one client can serve every request that shares it. `None`
/// means that call would not build one (no custom proxy, system proxy off).
/// Everything the builder reads is part of the key, so a proxy that changes
/// while the app runs still yields a new client.
fn proxy_config_key(proxy_url: Option<&str>, use_system_proxy: Option<bool>) -> Option<String> {
    if let Some(url) = proxy_url {
        if !url.is_empty() {
            return Some(format!("custom:{url}"));
        }
    }
    if !use_system_proxy.unwrap_or(false) {
        return None;
    }
    let var = |name: &str| std::env::var(name).unwrap_or_default();
    let mut key = format!(
        "env:{}|{}|{}|{}|{}|{}",
        var("ALL_PROXY"),
        var("all_proxy"),
        var("HTTP_PROXY"),
        var("http_proxy"),
        var("HTTPS_PROXY"),
        var("https_proxy")
    );
    #[cfg(target_os = "windows")]
    {
        key.push_str("|win:");
        key.push_str(&system_proxy_setting());
    }
    Some(key)
}

/// The Windows system proxy setting as the builder sees it: enabled flag and
/// server list.
#[cfg(target_os = "windows")]
fn system_proxy_setting() -> String {
    let settings = RegKey::predef(HKEY_CURRENT_USER)
        .open_subkey("Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings");
    match settings {
        Ok(settings) => {
            let enabled = settings.get_value::<u32, _>("ProxyEnable").unwrap_or(0);
            let server = settings
                .get_value::<String, _>("ProxyServer")
                .unwrap_or_default();
            format!("{enabled}:{server}")
        }
        Err(_) => "unreadable".to_string(),
    }
}

/// `cache[key]`, building it with `build` the first time. A build that yields
/// `None` is not remembered, so the caller re-tries it next time exactly as it
/// would without a cache.
fn cached_or_insert<T: Clone>(
    cache: &mut HashMap<String, T>,
    key: &str,
    build: impl FnOnce() -> Option<T>,
) -> Option<T> {
    if let Some(hit) = cache.get(key) {
        return Some(hit.clone());
    }
    let built = build()?;
    cache.insert(key.to_string(), built.clone());
    Some(built)
}

fn client_with_proxy(proxy_url: Option<String>, use_system_proxy: Option<bool>) -> Option<Client> {
    if let Some(url) = proxy_url {
        if !url.is_empty() {
            let builder = Client::builder()
                .tcp_nodelay(true)
                .user_agent("MediaTrove/1.0")
                .connect_timeout(Duration::from_secs(AI_CONNECT_TIMEOUT_SECS))
                .read_timeout(Duration::from_secs(AI_READ_TIMEOUT_SECS))
                .timeout(Duration::from_secs(AI_TOTAL_TIMEOUT_SECS))
                .proxy(reqwest::Proxy::all(url).ok()?);
            return builder.build().ok();
        }
    }
    if use_system_proxy.unwrap_or(false) {
        let http = std::env::var("HTTP_PROXY").ok().or_else(|| std::env::var("http_proxy").ok());
        let https = std::env::var("HTTPS_PROXY").ok().or_else(|| std::env::var("https_proxy").ok());
        let all = std::env::var("ALL_PROXY").ok().or_else(|| std::env::var("all_proxy").ok());

        let mut builder = Client::builder()
            .tcp_nodelay(true)
            .user_agent("MediaTrove/1.0")
            .connect_timeout(Duration::from_secs(AI_CONNECT_TIMEOUT_SECS))
            .read_timeout(Duration::from_secs(AI_READ_TIMEOUT_SECS))
            .timeout(Duration::from_secs(AI_TOTAL_TIMEOUT_SECS));
        let mut any = false;
        if let Some(a) = all {
            if !a.is_empty() {
                if let Ok(p) = reqwest::Proxy::all(a) { builder = builder.proxy(p); any = true; }
            }
        } else {
            if let Some(h) = http { if !h.is_empty() { if let Ok(p) = reqwest::Proxy::http(h) { builder = builder.proxy(p); any = true; } } }
            if let Some(s) = https { if !s.is_empty() { if let Ok(p) = reqwest::Proxy::https(s) { builder = builder.proxy(p); any = true; } } }
        }
        if any {
            if let Ok(c) = builder.build() { return Some(c); }
        }

        #[cfg(target_os = "windows")]
        {
            if let Ok(internet_settings) = RegKey::predef(HKEY_CURRENT_USER).open_subkey("Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings") {
                let enabled: Result<u32, _> = internet_settings.get_value("ProxyEnable");
                if enabled.ok().unwrap_or(0) != 0 {
                    if let Ok(server) = internet_settings.get_value::<String, _>("ProxyServer") {
                        let mut http_u: Option<String> = None;
                        let mut https_u: Option<String> = None;
                        let mut socks_u: Option<String> = None;
                        if server.contains('=') {
                            for part in server.split(';') {
                                let mut kv = part.splitn(2, '=');
                                let k = kv.next().unwrap_or("").to_lowercase();
                                let v = kv.next().unwrap_or("");
                                let url = if v.starts_with("http://") || v.starts_with("https://") || v.starts_with("socks5://") { v.to_string() } else {
                                    match k.as_str() { "socks" => format!("socks5://{}", v), _ => format!("http://{}", v) }
                                };
                                match k.as_str() {
                                    "http" => http_u = Some(url),
                                    "https" => https_u = Some(url),
                                    "socks" => socks_u = Some(url),
                                    _ => {}
                                }
                            }
                        } else {
                            let v = server;
                            let url = if v.starts_with("http://") || v.starts_with("https://") || v.starts_with("socks5://") { v } else { format!("http://{}", v) };
                            http_u = Some(url.clone());
                            https_u = Some(url);
                        }
                        let mut builder = Client::builder()
                            .tcp_nodelay(true)
                            .user_agent("MediaTrove/1.0")
                            .connect_timeout(Duration::from_secs(AI_CONNECT_TIMEOUT_SECS))
                            .read_timeout(Duration::from_secs(AI_READ_TIMEOUT_SECS))
                            .timeout(Duration::from_secs(AI_TOTAL_TIMEOUT_SECS));
                        let mut have = false;
                        if let Some(s) = socks_u { if let Ok(p) = reqwest::Proxy::all(s) { builder = builder.proxy(p); have = true; } }
                        else {
                            if let Some(h) = http_u { if let Ok(p) = reqwest::Proxy::http(h) { builder = builder.proxy(p); have = true; } }
                            if let Some(hs) = https_u { if let Ok(p) = reqwest::Proxy::https(hs) { builder = builder.proxy(p); have = true; } }
                        }
                        if have { if let Ok(c) = builder.build() { return Some(c); } }
                    }
                }
            }
        }
    }
    None
}
// --- Search Logic (Same as before) ---

/// Vertex AI Search (Agent Search) via the API-key `searchLite` variant.
/// Only public-website data stores are searchable this way, which matches this
/// app's use case. Google sunset the Custom Search JSON API (no new sign-ups,
/// serving ends 2027-01-01) and names Vertex AI Search as its replacement.
async fn vertex_search(client: &Client, query: &str, api_key: &str, project: &str, engine: &str, location: &str) -> Result<Vec<SearchResultItem>, Box<dyn Error + Send + Sync>> {
    let host = if location == "global" || location.is_empty() {
        "discoveryengine.googleapis.com".to_string()
    } else {
        format!("{}-discoveryengine.googleapis.com", location)
    };
    let url = format!(
        "https://{}/v1/projects/{}/locations/{}/collections/default_collection/engines/{}/servingConfigs/default_search:searchLite?key={}",
        host,
        urlencoding::encode(project),
        urlencoding::encode(location),
        urlencoding::encode(engine),
        urlencoding::encode(api_key)
    );

    let fut = client
        .post(&url)
        .header("Content-Type", "application/json")
        .json(&serde_json::json!({ "query": query, "pageSize": 8 }))
        .send();
    let resp = tokio::time::timeout(std::time::Duration::from_secs(30), fut)
        .await??;

    if resp.status() == reqwest::StatusCode::TOO_MANY_REQUESTS {
        return Err("Vertex AI Search Quota Exceeded (429). Please check your API key billing/quota.".into());
    }
    if !resp.status().is_success() {
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        return Err(format!("Vertex AI Search API Error ({}): {}", status, text).into());
    }

    let resp = resp.json::<Value>().await?;

    let mut results = Vec::new();
    if let Some(items) = resp["results"].as_array() {
        for item in items {
            let doc = &item["document"];
            // Website data stores return titles/links/snippets under
            // document.derivedStructData; structured stores use structData.fields.
            let derived = &doc["derivedStructData"];
            let sdata = &doc["structData"]["fields"];
            let pick_str = |v: &Value| v.as_str().unwrap_or("").trim().to_string();
            let mut title = pick_str(&derived["title"]);
            if title.is_empty() { title = pick_str(&sdata["title"]); }
            let mut link = pick_str(&derived["link"]);
            if link.is_empty() { link = pick_str(&derived["uri"]); }
            if link.is_empty() { link = pick_str(&sdata["link"]); }
            if link.is_empty() { link = pick_str(&sdata["uri"]); }

            let mut snippet = String::new();
            if let Some(snips) = derived["snippets"].as_array() {
                for s in snips {
                    let c = pick_str(&s["snippet"]);
                    if !c.is_empty() { snippet = c; break; }
                }
            }
            if snippet.is_empty() {
                if let Some(answers) = derived["extractive_answers"].as_array() {
                    for a in answers {
                        let c = pick_str(&a["content"]);
                        if !c.is_empty() { snippet = c; break; }
                    }
                }
            }
            if snippet.is_empty() { snippet = pick_str(&sdata["description"]); }

            // No usable title/link: derive one from the document name so the
            // result still carries something the UI can show.
            if title.is_empty() && !link.is_empty() {
                title = link.trim_end_matches('/').rsplit('/').next().unwrap_or("").to_string();
            }
            if title.is_empty() && link.is_empty() { continue; }

            results.push(SearchResultItem {
                title,
                snippet,
                link,
                image: None,
                metadata: Some(doc.clone()),
            });
        }
    }
    Ok(results)
}

async fn serper_search(client: &Client, query: &str, api_key: &str, search_type: Option<&str>) -> Result<Vec<SearchResultItem>, Box<dyn Error + Send + Sync>> {
    let url = if search_type == Some("image") {
        "https://google.serper.dev/images"
    } else {
        "https://google.serper.dev/search"
    };

    let fut = client
        .post(url)
        .header("X-API-KEY", api_key)
        .header("Content-Type", "application/json")
        .json(&serde_json::json!({ "q": query, "safe": "off", "num": 8 }))
        .send();
    let resp = tokio::time::timeout(std::time::Duration::from_secs(30), fut)
        .await??;

    if resp.status() == reqwest::StatusCode::TOO_MANY_REQUESTS {
        return Err("Serper Search Quota Exceeded (429). Please check your API key billing/quota.".into());
    }
    if !resp.status().is_success() {
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        return Err(format!("Serper API Error ({}): {}", status, text).into());
    }

    let resp = resp.json::<Value>().await?;
        
    let mut results = Vec::new();
    
    if search_type == Some("image") {
        if let Some(images) = resp["images"].as_array() {
            for img in images {
                let title = img["title"].as_str().unwrap_or("").to_string();
                let snippet = img["domain"].as_str().unwrap_or("").to_string(); // Serper images don't have snippets usually
                let link = img["link"].as_str().unwrap_or("").to_string();
                let image_url = img["imageUrl"].as_str().map(|s| s.to_string());
                
                results.push(SearchResultItem {
                    title,
                    snippet,
                    link,
                    image: image_url,
                    metadata: None,
                });
            }
        }
    } else if let Some(organic) = resp["organic"].as_array() {
        for item in organic {
            let title = item["title"].as_str().unwrap_or("").to_string();
            let snippet = item["snippet"].as_str().unwrap_or("").to_string();
            let link = item["link"].as_str().unwrap_or("").to_string();
            let date = item["date"].as_str().map(|s| s.to_string());
            let attributes = item["attributes"].clone();
            
            let mut metadata = serde_json::Map::new();
            if let Some(d) = date {
                metadata.insert("date".to_string(), Value::String(d));
            }
            if let Some(attrs) = attributes.as_object() {
                for (k, v) in attrs {
                    metadata.insert(k.clone(), v.clone());
                }
            }
            
            results.push(SearchResultItem {
                title,
                snippet,
                link,
                image: None,
                metadata: Some(Value::Object(metadata)),
            });
        }
    }
    Ok(results)
}

/// DeepSeek's standalone Search API (docs 2026-10, image search added
/// 2026-12-25): POST /v1/tools/search, Bearer-authenticated with the same key
/// as the chat API, backed by their in-house engine. Text results come back
/// ranked (rerank_score); image results carry an `image` object with a
/// temporary proxy URL (valid for 7 days) plus the original image URL.
const DEEPSEEK_SEARCH_URL: &str = "https://api.deepseek.com/v1/tools/search";
/// Total budget for one DeepSeek Search API call — headers and body together.
/// Normal answers take 0.3-0.6 s; the API occasionally sends the headers and
/// then stalls the body until the HTTP client gives up (seen live: 120 s
/// until the read timeout fired, and one answer that took 55 s), so the whole
/// exchange is bounded and a timed-out or broken attempt is retried once on a
/// fresh request. An API answer (4xx) is final.
const DEEPSEEK_SEARCH_TIMEOUT: Duration = Duration::from_secs(20);

/// One attempt's outcome: an answer, a failure worth another attempt, or a
/// final error to report as is.
enum DeepSeekAttempt {
    Done(Vec<SearchResultItem>),
    Retry(Box<dyn Error + Send + Sync>),
    Fail(Box<dyn Error + Send + Sync>),
}

async fn deepseek_search_once(
    client: &Client,
    url: &str,
    query: &str,
    api_key: &str,
    search_type: Option<&str>,
) -> DeepSeekAttempt {
    let q: String = query.chars().take(128).collect();
    let body = if search_type == Some("image") {
        serde_json::json!({ "type": "text_to_image", "query": q, "count": 8 })
    } else {
        serde_json::json!({ "query": q, "count": 8 })
    };
    let resp = match client
        .post(url)
        .header("Authorization", format!("Bearer {}", api_key))
        .header("Content-Type", "application/json")
        .json(&body)
        .send()
        .await
    {
        Ok(r) => r,
        Err(e) => return DeepSeekAttempt::Retry(e.into()),
    };

    let status = resp.status();
    if status == reqwest::StatusCode::TOO_MANY_REQUESTS {
        return DeepSeekAttempt::Fail(
            "DeepSeek Search Quota Exceeded (429). Please check your API key billing/quota.".into(),
        );
    }
    if !status.is_success() {
        let text = resp.text().await.unwrap_or_default();
        let err: Box<dyn Error + Send + Sync> =
            format!("DeepSeek Search API Error ({}): {}", status, text).into();
        return if status.is_server_error() {
            DeepSeekAttempt::Retry(err)
        } else {
            DeepSeekAttempt::Fail(err)
        };
    }

    let resp = match resp.json::<Value>().await {
        Ok(v) => v,
        Err(e) => return DeepSeekAttempt::Retry(e.into()),
    };
    let mut results = Vec::new();
    if let Some(items) = resp["results"].as_array() {
        for item in items {
            let title = item["title"].as_str().unwrap_or("").to_string();
            let link = item["url"].as_str().unwrap_or("").to_string();
            let snippet = item["snippet"].as_str()
                .or_else(|| item["summary"].as_str())
                .unwrap_or("")
                .to_string();
            if title.is_empty() && link.is_empty() {
                continue;
            }
            // Image search: `image.url` is a hosted proxy link that works in
            // an <img> tag without an API key (expires after 7 days; the app
            // caches the bytes locally). `originurl` is the source-site
            // original, which may be hotlink-protected or unreachable.
            let image = if search_type == Some("image") {
                item["image"]["url"]
                    .as_str()
                    .or_else(|| item["image"]["originurl"].as_str())
                    .or_else(|| item["image"]["thumbnail_url"].as_str())
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
            } else {
                None
            };
            results.push(SearchResultItem {
                title,
                snippet,
                link,
                image,
                metadata: if search_type == Some("image") { Some(item["image"].clone()) } else { None },
            });
        }
    }
    DeepSeekAttempt::Done(results)
}

async fn deepseek_search_with(
    client: &Client,
    url: &str,
    query: &str,
    api_key: &str,
    search_type: Option<&str>,
    timeout: Duration,
) -> Result<Vec<SearchResultItem>, Box<dyn Error + Send + Sync>> {
    let mut last_err: Option<Box<dyn Error + Send + Sync>> = None;
    for attempt in 0..2 {
        let outcome = tokio::time::timeout(
            timeout,
            deepseek_search_once(client, url, query, api_key, search_type),
        )
        .await
        .unwrap_or_else(|_| DeepSeekAttempt::Retry("DeepSeek Search API timed out".into()));
        match outcome {
            DeepSeekAttempt::Done(items) => return Ok(items),
            DeepSeekAttempt::Fail(e) => return Err(e),
            DeepSeekAttempt::Retry(e) => {
                last_err = Some(if attempt == 0 {
                    format!("DeepSeek Search API attempt failed, retried once: {}", e).into()
                } else {
                    e
                });
            }
        }
    }
    Err(last_err.unwrap_or_else(|| "DeepSeek Search API failed".into()))
}

async fn deepseek_search(
    client: &Client,
    query: &str,
    api_key: &str,
    search_type: Option<&str>,
) -> Result<Vec<SearchResultItem>, Box<dyn Error + Send + Sync>> {
    deepseek_search_with(
        client,
        DEEPSEEK_SEARCH_URL,
        query,
        api_key,
        search_type,
        DEEPSEEK_SEARCH_TIMEOUT,
    )
    .await
}


async fn yandex_search(client: &Client, query: &str, user: &str, api_key: &str) -> Result<Vec<SearchResultItem>, Box<dyn Error + Send + Sync>> {
    let url = format!(
        "https://yandex.com/search/xml?user={}&key={}&l10n=en&filter=none&query={}",
        urlencoding::encode(user),
        urlencoding::encode(api_key),
        urlencoding::encode(query)
    );

    let fut = client.get(&url).send();
    let resp = tokio::time::timeout(std::time::Duration::from_secs(12), fut).await??;
    if !resp.status().is_success() {
        let text = resp.text().await.unwrap_or_default();
        return Err(format!("Yandex API Error: {}", text).into());
    }

    let text = resp.text().await?;
    let mut results = Vec::new();

    let mut reader = Reader::from_str(&text);
    reader.trim_text(true);
    let mut buf = Vec::new();

    let mut in_doc = false;
    let mut in_title = false;
    let mut in_url = false;
    let mut in_passage = false;

    let mut title = String::new();
    let mut link = String::new();
    let mut snippet = String::new();

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) => {
                let name: Vec<u8> = e.name().as_ref().to_vec();
                if name.as_slice() == b"doc" { in_doc = true; }
                else if name.as_slice() == b"title" && in_doc { in_title = true; }
                else if name.as_slice() == b"url" && in_doc { in_url = true; }
                else if name.as_slice() == b"passage" && in_doc { in_passage = true; }
            }
            Ok(Event::Text(t)) => {
                let val = t.unescape().unwrap_or_default().to_string();
                if in_title { title = val; }
                else if in_url { link = val; }
                else if in_passage && snippet.is_empty() { snippet = val; }
            }
            Ok(Event::End(e)) => {
                let name: Vec<u8> = e.name().as_ref().to_vec();
                if name.as_slice() == b"title" { in_title = false; }
                else if name.as_slice() == b"url" { in_url = false; }
                else if name.as_slice() == b"passage" { in_passage = false; }
                else if name.as_slice() == b"doc" {
                    if !title.is_empty() || !link.is_empty() {
                        results.push(SearchResultItem {
                            title: title.clone(),
                            snippet: snippet.clone(),
                            link: link.clone(),
                            image: None,
                            metadata: None,
                        });
                    }
                    in_doc = false;
                    title.clear();
                    link.clear();
                    snippet.clear();
                }
            }
            Ok(Event::Eof) => break,
            Err(_) => break,
            _ => {}
        }
        buf.clear();
    }
    Ok(results)
}

fn parse_duckduckgo_ia(resp: &Value) -> Vec<SearchResultItem> {
    let mut results = Vec::new();
    // The Instant Answer API returns empty strings (not nulls) for unknown
    // queries; only treat a non-empty abstract as a usable result, otherwise
    // an all-empty placeholder item would be pushed and poison both the
    // results and the search cache.
    let abstract_text = resp["AbstractText"].as_str().map(str::trim).filter(|s| !s.is_empty());
    let abstract_url = resp["AbstractURL"].as_str().map(str::trim).filter(|s| !s.is_empty());
    if let (Some(abstract_text), Some(abstract_url)) = (abstract_text, abstract_url) {
        let heading = resp["Heading"].as_str().map(str::trim).filter(|s| !s.is_empty());
        let title = heading.unwrap_or(abstract_text).to_string();
        results.push(SearchResultItem {
            title,
            snippet: abstract_text.to_string(),
            link: abstract_url.to_string(),
            image: None,
            metadata: None,
        });
    }

    if let Some(related) = resp["RelatedTopics"].as_array() {
        for rt in related.iter().take(8) {
            let t = rt["Text"].as_str().unwrap_or("");
            let u = rt["FirstURL"].as_str().unwrap_or("");
            if !t.is_empty() && !u.is_empty() {
                results.push(SearchResultItem {
                    title: t.to_string(),
                    snippet: t.to_string(),
                    link: u.to_string(),
                    image: None,
                    metadata: None,
                });
            }
        }
    }
    results
}

/// DuckDuckGo's HTML endpoint answers a bot challenge (HTTP 202, "Unfortunately,
/// bots use DuckDuckGo too") once an IP makes more than a few requests, and
/// keeps answering it for five minutes and more (measured through a proxy exit,
/// 2026-12). A request sent in that window cannot succeed, so the endpoint is
/// skipped for a shorter cool-down and then tried again. The Instant Answer API
/// is a separate endpoint that kept answering during such a block; it is still
/// queried first.
const DDG_HTML_COOLDOWN_MS: u64 = 60 * 1000;
/// The frontend matches on "rate-limited" and then skips its own retry of the call.
const DDG_HTML_RATE_LIMITED: &str =
    "DuckDuckGo rate-limited: the HTML search endpoint is showing this IP a bot challenge";

/// Remembers when DuckDuckGo's HTML endpoint may be tried again.
#[derive(Default)]
struct DdgHtmlCircuit {
    blocked_until_ms: u64,
}

impl DdgHtmlCircuit {
    fn is_open(&self, now_ms: u64) -> bool {
        now_ms < self.blocked_until_ms
    }

    fn trip(&mut self, now_ms: u64) {
        self.blocked_until_ms = now_ms.saturating_add(DDG_HTML_COOLDOWN_MS);
    }
}

fn lock_circuit(circuit: &Mutex<DdgHtmlCircuit>) -> std::sync::MutexGuard<'_, DdgHtmlCircuit> {
    // A panic while holding the lock must not take the search endpoint down.
    circuit.lock().unwrap_or_else(|e| e.into_inner())
}

/// The challenge page is served with 202; a blocked IP gets 403.
fn is_bot_challenge(status: reqwest::StatusCode) -> bool {
    status == reqwest::StatusCode::ACCEPTED || status == reqwest::StatusCode::FORBIDDEN
}

#[derive(Debug)]
struct DdgChallenge(u16);

impl std::fmt::Display for DdgChallenge {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "DuckDuckGo HTML bot challenge (HTTP {})", self.0)
    }
}

impl std::error::Error for DdgChallenge {}

/// Both keyless DuckDuckGo endpoints. A struct so tests can point them at a
/// local server. The Instant Answer URL is `ia` + query + `ia_tail`.
struct DdgEndpoints {
    ia: String,
    ia_tail: String,
    html: String,
}

fn unix_ms_now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

async fn duckduckgo_search(
    client: &Client,
    query: &str,
    circuit: &Mutex<DdgHtmlCircuit>,
) -> Result<Vec<SearchResultItem>, Box<dyn Error + Send + Sync>> {
    duckduckgo_search_at(
        client,
        query,
        &DdgEndpoints {
            ia: "https://api.duckduckgo.com/?q=".to_string(),
            ia_tail: "&format=json&no_html=1&skip_disambig=1".to_string(),
            html: "https://html.duckduckgo.com/html/?q=".to_string(),
        },
        circuit,
        unix_ms_now(),
    )
    .await
}

async fn duckduckgo_search_at(
    client: &Client,
    query: &str,
    endpoints: &DdgEndpoints,
    circuit: &Mutex<DdgHtmlCircuit>,
    now_ms: u64,
) -> Result<Vec<SearchResultItem>, Box<dyn Error + Send + Sync>> {
    // Instant Answer first (it is the endpoint that is not rate-limited).
    let url = format!(
        "{}{}{}",
        endpoints.ia,
        urlencoding::encode(query),
        endpoints.ia_tail
    );
    let fut = client.get(&url).header("User-Agent", BROWSER_UA).send();
    let resp = tokio::time::timeout(std::time::Duration::from_secs(8), fut)
        .await??
        .json::<Value>()
        .await?;

    let mut results = parse_duckduckgo_ia(&resp);

    let need_html = results.is_empty() || query.to_ascii_lowercase().contains("site:");
    if need_html {
        // While the endpoint is blocking this IP the request is not sent at
        // all: it would fail and only add to the traffic that caused the block.
        let html_skipped = lock_circuit(circuit).is_open(now_ms);
        let mut extra: Option<Vec<SearchResultItem>> = None;
        if !html_skipped {
            match duckduckgo_html_search_at(client, query, &endpoints.html).await {
                Ok(items) => extra = Some(items),
                Err(e) => {
                    if e.is::<DdgChallenge>() {
                        lock_circuit(circuit).trip(now_ms);
                    }
                    // Other failures are ignored as before: the Instant
                    // Answer results stand on their own.
                }
            }
        }
        match extra {
            Some(mut items) => {
                let mut seen = std::collections::HashSet::<String>::new();
                for r in results.iter() {
                    seen.insert(r.link.to_string());
                }
                items.retain(|r| !r.link.is_empty() && !seen.contains(&r.link));
                results.extend(items);
            }
            None if results.is_empty() && lock_circuit(circuit).is_open(now_ms) => {
                // Neither endpoint answered and the one that would have is
                // skipped: say so. An empty list would be cached by
                // `web_search` and keep this query empty after the block lifts.
                return Err(DDG_HTML_RATE_LIMITED.into());
            }
            None => {}
        }
    }

    results.retain(|r| !r.link.trim().is_empty());
    Ok(results)
}

pub(crate) fn parse_duckduckgo_response_body(body: &str) -> Vec<SearchResultItem> {
    // Robust parsing using scraper
    let document = Html::parse_document(body);
    // .result is the container for each result
    // Note: DDG class names might vary, but result, result__a, result__snippet are standard for the HTML version
    let result_selector = Selector::parse(".result").unwrap();
    let link_selector = Selector::parse(".result__a").unwrap();
    let snippet_selector = Selector::parse(".result__snippet").unwrap();

    let mut results = Vec::new();
    
    for element in document.select(&result_selector) {
        if results.len() >= 10 { break; }
        
        // Extract Title & Link
        let (title, link) = if let Some(a_tag) = element.select(&link_selector).next() {
            let t = a_tag.text().collect::<Vec<_>>().join(" ");
            let l = a_tag.value().attr("href").unwrap_or("").to_string();
            (t, l)
        } else {
            continue;
        };
        
        if link.is_empty() { continue; }
        
        // Extract Snippet
        let snippet = if let Some(s_tag) = element.select(&snippet_selector).next() {
            s_tag.text().collect::<Vec<_>>().join(" ")
        } else {
            String::new()
        };

        // Decode DDG redirect links if necessary (uddg param)
        let final_link = if link.contains("duckduckgo.com/l/") || link.contains("uddg=") {
            if let Some(start) = link.find("uddg=") {
                let rest = &link[start+5..];
                let end = rest.find('&').unwrap_or(rest.len());
                let encoded = &rest[..end];
                urlencoding::decode(encoded).unwrap_or(std::borrow::Cow::Borrowed(encoded)).to_string()
            } else {
                link
            }
        } else {
            link
        };

        results.push(SearchResultItem {
            title: title.trim().to_string(),
            snippet: snippet.trim().to_string(),
            link: final_link,
            image: None,
            metadata: None,
        });
    }
    results
}

async fn duckduckgo_html_search_at(client: &Client, query: &str, base_url: &str) -> Result<Vec<SearchResultItem>, Box<dyn Error + Send + Sync>> {
    let url = format!("{}{}", base_url, urlencoding::encode(query));
    let fut = client.get(&url)
        .header("User-Agent", BROWSER_UA)
        .header("Accept-Language", "en-US,en;q=0.9")
        .header("Referer", "https://html.duckduckgo.com/")
        .send();
        
    let resp = tokio::time::timeout(std::time::Duration::from_secs(10), fut).await??;
    let status = resp.status();
    if is_bot_challenge(status) {
        return Err(DdgChallenge(status.as_u16()).into());
    }
    if !status.is_success() {
        let text = resp.text().await.unwrap_or_default();
        // The body is a whole error page; a short excerpt is enough to tell
        // failures apart in the I/O log.
        let excerpt: String = text.chars().take(200).collect();
        return Err(format!("DuckDuckGo HTML Error ({}): {}", status, excerpt).into());
    }
    let body = resp.text().await.unwrap_or_default();

    Ok(parse_duckduckgo_response_body(&body))
}

fn extract_meta_image(body: &str) -> Option<String> {
    let lower = body.to_ascii_lowercase();
    let needles = [
        r#"property="og:image""#,
        r#"property='og:image'"#,
        r#"name="og:image""#,
        r#"name='og:image'"#,
        r#"property="og:image:url""#,
        r#"property='og:image:url'"#,
        r#"property="og:image:secure_url""#,
        r#"property='og:image:secure_url'"#,
        r#"name="twitter:image""#,
        r#"name='twitter:image'"#,
        r#"property="twitter:image""#,
        r#"property='twitter:image'"#,
    ];

    for needle in needles.iter() {
        if let Some(i) = lower.find(needle) {
            let meta_start = lower[..i].rfind("<meta").unwrap_or(i);
            let tail = &lower[meta_start..];
            let end_rel = tail.find('>').unwrap_or(tail.len());
            let tag_lower = &lower[meta_start..meta_start + end_rel];
            let tag = &body[meta_start..meta_start + end_rel];
            if let Some(v) = extract_meta_content(tag, tag_lower) {
                if !v.is_empty() {
                    return Some(v);
                }
            }
        }
    }
    None
}

fn extract_meta_content(tag: &str, tag_lower: &str) -> Option<String> {
    let k = "content=";
    let i = tag_lower.find(k)?;
    let mut rest = &tag[i + k.len()..];
    let mut rest_lower = &tag_lower[i + k.len()..];

    if rest.starts_with('"') || rest.starts_with('\'') {
        let q = rest.chars().next().unwrap();
        rest = &rest[1..];
        rest_lower = &rest_lower[1..];
        let end = rest_lower.find(q)?;
        return Some(rest[..end].to_string());
    }

    let mut end = rest_lower.len();
    for (idx, ch) in rest_lower.char_indices() {
        if ch.is_whitespace() || ch == '>' {
            end = idx;
            break;
        }
    }
    Some(rest[..end].trim().to_string())
}

fn resolve_url(base: &str, v: &str) -> String {
    let s = v.trim();
    if s.is_empty() {
        return String::new();
    }
    if s.starts_with("http://") || s.starts_with("https://") {
        return s.to_string();
    }
    if s.starts_with("//") {
        let scheme = if base.starts_with("http://") { "http:" } else { "https:" };
        return format!("{}{}", scheme, s);
    }
    if s.starts_with('/') {
        if let Some(p) = base.find("://") {
            let after = &base[p + 3..];
            let host_end = after.find('/').unwrap_or(after.len());
            let root = &base[..p + 3 + host_end];
            return format!("{}{}", root, s);
        }
        return format!("https://{}", s.trim_start_matches('/'));
    }
    if let Some(pos) = base.rfind('/') {
        return format!("{}{}", &base[..pos + 1], s);
    }
    s.to_string()
}

fn douban_request_headers() -> reqwest::header::HeaderMap {
    use reqwest::header::{ACCEPT, ACCEPT_LANGUAGE, HeaderMap, HeaderValue, REFERER, USER_AGENT};
    // Douban serves 403/418 anti-crawler pages to non-browser agents; mimic a
    // real browser request closely enough to fetch the public pages.
    let mut headers = HeaderMap::new();
    headers.insert(USER_AGENT, HeaderValue::from_static(BROWSER_UA));
    headers.insert(ACCEPT, HeaderValue::from_static("text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"));
    headers.insert(ACCEPT_LANGUAGE, HeaderValue::from_static("zh-CN,zh;q=0.9,en;q=0.8"));
    headers.insert(REFERER, HeaderValue::from_static("https://movie.douban.com/"));
    headers
}

/// Normalized title key used to compare a localized title against a
/// suggestion/search result: strip HTML tags, decode the common entities and
/// keep only letters/digits/CJK, lowercased.
fn cover_norm_title(s: &str) -> String {
    let mut clean = String::with_capacity(s.len());
    let mut in_tag = false;
    for ch in s.chars() {
        match ch {
            '<' => in_tag = true,
            '>' => in_tag = false,
            _ if !in_tag => clean.push(ch),
            _ => {}
        }
    }
    let clean = clean
        .replace("&amp;", "&")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&nbsp;", " ");
    clean
        .chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(|c| c.to_lowercase())
        .collect()
}

#[command]
async fn douban_cover(title: String, kind: Option<String>, state: State<'_, AppState>) -> Result<String, String> {
    let q = urlencoding::encode(&title);
    let is_short_drama = kind
        .as_deref()
        .map(|k| { let l = k.to_lowercase(); l.contains("short") || k.contains("短剧") })
        .unwrap_or(false);
    let headers = douban_request_headers();
    // The public suggest endpoint returns structured JSON (title/img/url) and
    // is far less rate-limited than the JS-rendered subject_search page. Use
    // it first: it carries the poster URL directly and matches Chinese works
    // (including many short dramas) that the movie/book search never shows.
    let suggest_url = format!("https://movie.douban.com/j/subject_suggest?q={}", q);
    if let Ok(Ok(resp)) = tokio::time::timeout(
        std::time::Duration::from_secs(8),
        state.direct_client.get(&suggest_url).headers(headers.clone()).send(),
    ).await {
        if resp.status().is_success() {
            if let Ok(items) = resp.json::<Value>().await {
                if let Some(arr) = items.as_array() {
                    let qn = cover_norm_title(&title);
                    let mut best: Option<(i32, String, String)> = None;
                    for it in arr {
                        let img = it.get("img").and_then(|v| v.as_str()).unwrap_or("").trim();
                        if img.is_empty() { continue; }
                        let t = it.get("title").and_then(|v| v.as_str()).unwrap_or("");
                        let sub = it.get("sub_title").and_then(|v| v.as_str()).unwrap_or("");
                        let tn = cover_norm_title(t);
                        let sn = cover_norm_title(sub);
                        let mut score = 0;
                        if !qn.is_empty() && tn == qn { score = 2; }
                        else if !qn.is_empty() && (tn.starts_with(&qn) || tn.contains(&qn)) { score = 1; }
                        else if !sn.is_empty() && sn == qn { score = 2; }
                        else if !qn.is_empty() && !tn.is_empty() && tn.chars().count() >= 2 && qn.contains(&tn) { score = 1; }
                        // Require a title connection: an unrelated suggestion
                        // must not inject the wrong poster.
                        if score == 0 { continue; }
                        let url = it.get("url").and_then(|v| v.as_str()).unwrap_or("").to_string();
                        let replace = match &best {
                            Some((bs, _, _)) => score > *bs,
                            None => true,
                        };
                        if replace {
                            best = Some((score, img.replace("\\/", "/"), url));
                        }
                    }
                    if let Some((_, img, url)) = best {
                        let body = serde_json::json!({ "ok": true, "url": url, "image": img, "source": "suggest" }).to_string();
                        return Ok(body);
                    }
                    // Valid but empty suggest answer: for short dramas this
                    // endpoint is the authoritative Douban lookup, so skip the
                    // slow JS-rendered fallback pages (Bilibili runs next).
                    if is_short_drama {
                        return Ok(serde_json::json!({ "ok": false, "source": "suggest" }).to_string());
                    }
                }
            }
        }
    }
    // Prefer movie search, then book
    let urls = vec![
        format!("https://movie.douban.com/subject_search?search_text={}&cat=1002", q),
        format!("https://book.douban.com/subject_search?search_text={}&cat=1001", q),
        format!("https://www.douban.com/search?q={}", q)
    ];
    // Helper: extract first subject URL via simple patterns
    fn find_subject_url(body: &str) -> Option<String> {
        let keys = ["https://movie.douban.com/subject/", "https://book.douban.com/subject/"];
        for k in keys.iter() {
            if let Some(idx) = body.find(k) {
                // read until next quote
                let tail = &body[idx..];
                let end = tail.find('"').unwrap_or(tail.len());
                let url = &tail[..end];
                if url.contains("/subject/") { return Some(url.to_string()); }
            }
        }
        None
    }
    // Helper: parse og:image from subject page
    fn find_og_image(body: &str) -> Option<String> {
        let pat = r#"property="og:image""#;
        if let Some(i) = body.find(pat) {
            let tail = &body[i..];
            if let Some(ci) = tail.find("content=\"") {
                let rest = &tail[ci + 9..];
                if let Some(end) = rest.find('"') {
                    let img = &rest[..end];
                    if !img.is_empty() { return Some(img.to_string()); }
                }
            }
        }
        None
    }
    // 1) Fetch search page(s) using direct client (domestic)
    let mut subject_url: Option<String> = None;
    for u in urls {
        if subject_url.is_some() { break; }
        let fut = state.direct_client.get(&u).headers(headers.clone()).send();
        let res = tokio::time::timeout(std::time::Duration::from_secs(8), fut).await;
        if let Ok(Ok(resp)) = res {
            // A non-2xx anti-crawler page carries no usable results; try the
            // next search URL instead of parsing it as "no results".
            if !resp.status().is_success() { continue; }
            if let Ok(text) = resp.text().await {
                if let Some(su) = find_subject_url(&text) {
                    subject_url = Some(su);
                    break;
                }
            }
        }
    }
    // 2) Fetch subject page and extract og:image
    if let Some(su) = subject_url {
        let fut = state.direct_client.get(&su).headers(headers).send();
        let mut status_code: Option<u16> = None;
        if let Ok(Ok(resp)) = tokio::time::timeout(std::time::Duration::from_secs(8), fut).await {
            status_code = Some(resp.status().as_u16());
            if resp.status().is_success() {
                if let Ok(text) = resp.text().await {
                    if let Some(img) = find_og_image(&text) {
                        let body = serde_json::json!({ "ok": true, "url": su, "image": img }).to_string();
                        return Ok(body);
                    }
                }
            }
        }
        // Surface the HTTP status (when known) so failures are diagnosable
        // from the frontend I/O logs.
        let body = match status_code {
            Some(s) => serde_json::json!({ "ok": false, "url": su, "status": s }).to_string(),
            None => serde_json::json!({ "ok": false, "url": su }).to_string(),
        };
        return Ok(body);
    }
    Ok(serde_json::json!({ "ok": false }).to_string())
}

fn bilibili_request_headers() -> reqwest::header::HeaderMap {
    use reqwest::header::{ACCEPT, ACCEPT_LANGUAGE, HeaderMap, HeaderValue, REFERER, USER_AGENT};
    let mut headers = HeaderMap::new();
    headers.insert(USER_AGENT, HeaderValue::from_static(BROWSER_UA));
    headers.insert(ACCEPT, HeaderValue::from_static("application/json, text/plain, */*"));
    headers.insert(ACCEPT_LANGUAGE, HeaderValue::from_static("zh-CN,zh;q=0.9,en;q=0.8"));
    headers.insert(REFERER, HeaderValue::from_static("https://search.bilibili.com/"));
    headers
}

fn bili_cn_number(s: &str) -> Option<u32> {
    let t = s.trim();
    if t.is_empty() { return None; }
    if t.chars().all(|c| c.is_ascii_digit()) {
        return t.parse::<u32>().ok();
    }
    let val = |c: char| -> Option<u32> {
        match c {
            '零' => Some(0), '一' => Some(1), '二' => Some(2), '三' => Some(3), '四' => Some(4),
            '五' => Some(5), '六' => Some(6), '七' => Some(7), '八' => Some(8), '九' => Some(9),
            _ => None,
        }
    };
    let chars: Vec<char> = t.chars().collect();
    match chars.len() {
        1 => if chars[0] == '十' { Some(10) } else { val(chars[0]) },
        2 => {
            if chars[0] == '十' { val(chars[1]).map(|v| 10 + v) }
            else if chars[1] == '十' { val(chars[0]).map(|v| v * 10) }
            else { None }
        }
        3 => {
            if chars[1] == '十' {
                let a = val(chars[0])?;
                let b = val(chars[2])?;
                Some(a * 10 + b)
            } else { None }
        }
        _ => None,
    }
}

/// (start_byte, end_byte, season_number) of a season marker in a normalized
/// title: "污染者第三季" -> (9, 18, 3), "signalseason3" -> (6, 13, 3).
/// Scans every 第 so episode markers after the season ("第3季第1集") don't
/// hide the season marker.
fn bili_season_info(norm: &str) -> Option<(usize, usize, u32)> {
    let mut search_from = 0;
    while let Some(rel) = norm[search_from..].find('第') {
        let start = search_from + rel;
        let after_idx = start + '第'.len_utf8();
        let after = &norm[after_idx..];
        if let Some(end_rel) = after.find('季') {
            if let Some(n) = bili_cn_number(&after[..end_rel]) {
                return Some((start, after_idx + end_rel + '季'.len_utf8(), n));
            }
        }
        search_from = after_idx;
        if search_from >= norm.len() { break; }
    }
    if let Some(start) = norm.rfind("season") {
        let after_idx = start + "season".len();
        let after = &norm[after_idx..];
        let digits: String = after.chars().take_while(|c| c.is_ascii_digit()).collect();
        if !digits.is_empty() {
            if let Ok(n) = digits.parse::<u32>() {
                return Some((start, after_idx + digits.len(), n));
            }
        }
    }
    None
}

fn bili_strip_season(norm: &str) -> String {
    match bili_season_info(norm) {
        Some((start, end, _)) if end >= norm.len() => norm[..start].to_string(),
        _ => norm.to_string(),
    }
}

/// Pick a Bilibili video cover whose title matches the work. Bilibili mirrors
/// many Douyin-native short dramas (often uploaded by the same creator), so
/// the video cover is a usable keyless poster source for titles absent from
/// TMDB/Douban/OMDb. Title relevance is required — unrelated trending videos
/// must never win just because they rank first.
fn pick_bilibili_cover(title: &str, payload: &Value) -> Option<Value> {
    let results = payload.get("data")?.get("result")?.as_array()?;
    let q = cover_norm_title(title);
    if q.is_empty() { return None; }
    let q_season = bili_season_info(&q).map(|(_, _, n)| n);
    let q_base = bili_strip_season(&q);
    let mut best: Option<(i64, Value)> = None;
    for r in results {
        let pic = r.get("pic").and_then(|v| v.as_str()).unwrap_or("").trim();
        if pic.is_empty() { continue; }
        let raw_title = r.get("title").and_then(|v| v.as_str()).unwrap_or("");
        let rt = cover_norm_title(raw_title);
        if rt.is_empty() { continue; }
        let rt_season = bili_season_info(&rt).map(|(_, _, n)| n);
        // An explicit different season must not stand in for the requested one.
        if let (Some(a), Some(b)) = (q_season, rt_season) {
            if a != b { continue; }
        }
        let mut score: i64 = if rt == q {
            1000
        } else if rt.starts_with(&q) {
            900
        } else if rt.contains(&q) {
            800
        } else if !q_base.is_empty() && q_base != q
            && (rt == q_base || rt.starts_with(&q_base) || rt.contains(&q_base)) {
            // The query names a season but this upload omits the season
            // marker (e.g. a full-series upload): accept, below exact season
            // matches.
            450
        } else {
            continue;
        };
        for weak in ["解说", "影评", "reaction", "吐槽", "混剪"] {
            if raw_title.contains(weak) { score -= 120; }
        }
        let play = r.get("play").and_then(|v| v.as_i64()).unwrap_or(0);
        score += (play.min(2_000_000) / 20_000) as i64;
        let image = if let Some(rest) = pic.strip_prefix("//") {
            format!("https://{}", rest)
        } else if let Some(rest) = pic.strip_prefix("http://") {
            format!("https://{}", rest)
        } else if pic.starts_with("https://") {
            pic.to_string()
        } else {
            format!("https://{}", pic)
        };
        let url = r.get("arcurl").and_then(|v| v.as_str()).unwrap_or("");
        let url = if let Some(rest) = url.strip_prefix("http://") {
            format!("https://{}", rest)
        } else { url.to_string() };
        let author = r.get("author").and_then(|v| v.as_str()).unwrap_or("");
        let mut display_title = String::new();
        let mut in_tag = false;
        for ch in raw_title.chars() {
            match ch {
                '<' => in_tag = true,
                '>' => in_tag = false,
                _ if !in_tag => display_title.push(ch),
                _ => {}
            }
        }
        let candidate = serde_json::json!({
            "ok": true,
            "image": image,
            "url": url,
            "title": display_title.trim(),
            "author": author,
            "season": rt_season,
            "source": "bilibili"
        });
        if best.as_ref().map(|(bs, _)| score > *bs).unwrap_or(true) {
            best = Some((score, candidate));
        }
    }
    best.map(|(_, v)| v)
}

#[command]
async fn bilibili_cover(title: String, kind: Option<String>, state: State<'_, AppState>) -> Result<String, String> {
    let _ = kind;
    let keyword = title
        .chars()
        .map(|c| if "《》「」『』\"'“”‘’".contains(c) { ' ' } else { c })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if keyword.is_empty() {
        return Ok(serde_json::json!({ "ok": false, "error": "empty title" }).to_string());
    }
    let headers = bilibili_request_headers();
    let client = &state.direct_client;
    // The anonymous search endpoint requires a buvid3 fingerprint cookie even
    // without login. Fetch a fresh one per lookup (cheap, no account needed).
    let mut buvid3 = String::new();
    let spi_fut = client
        .get("https://api.bilibili.com/x/frontend/finger/spi")
        .headers(headers.clone())
        .send();
    if let Ok(Ok(resp)) = tokio::time::timeout(std::time::Duration::from_secs(6), spi_fut).await {
        if resp.status().is_success() {
            if let Ok(v) = resp.json::<Value>().await {
                if let Some(b3) = v.get("data").and_then(|d| d.get("b_3")).and_then(|x| x.as_str()) {
                    buvid3 = b3.to_string();
                }
            }
        }
    }
    let url = format!(
        "https://api.bilibili.com/x/web-interface/search/type?search_type=video&keyword={}",
        urlencoding::encode(&keyword)
    );
    let mut req = client.get(&url).headers(headers);
    if !buvid3.is_empty() {
        req = req.header(reqwest::header::COOKIE, format!("buvid3={}", buvid3));
    }
    let resp = match tokio::time::timeout(std::time::Duration::from_secs(10), req.send()).await {
        Ok(Ok(r)) => r,
        Ok(Err(e)) => return Ok(serde_json::json!({ "ok": false, "error": e.to_string() }).to_string()),
        Err(_) => return Ok(serde_json::json!({ "ok": false, "error": "timeout" }).to_string()),
    };
    let status = resp.status().as_u16();
    if !resp.status().is_success() {
        return Ok(serde_json::json!({ "ok": false, "status": status }).to_string());
    }
    let payload: Value = match resp.json::<Value>().await {
        Ok(v) => v,
        Err(e) => return Ok(serde_json::json!({ "ok": false, "error": e.to_string() }).to_string()),
    };
    let code = payload.get("code").and_then(|v| v.as_i64()).unwrap_or(-1);
    if code != 0 {
        let message = payload.get("message").and_then(|v| v.as_str()).unwrap_or("");
        return Ok(serde_json::json!({ "ok": false, "code": code, "error": message }).to_string());
    }
    if let Some(found) = pick_bilibili_cover(&keyword, &payload) {
        return Ok(found.to_string());
    }
    Ok(serde_json::json!({ "ok": false }).to_string())
}

fn bing_request_headers() -> reqwest::header::HeaderMap {
    use reqwest::header::{ACCEPT, ACCEPT_LANGUAGE, HeaderMap, HeaderValue, USER_AGENT};
    let mut headers = HeaderMap::new();
    headers.insert(USER_AGENT, HeaderValue::from_static(BROWSER_UA));
    headers.insert(ACCEPT, HeaderValue::from_static("text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"));
    headers.insert(ACCEPT_LANGUAGE, HeaderValue::from_static("zh-CN,zh;q=0.9,en;q=0.8"));
    headers
}

/// Bing image results embed one JSON object per hit in the `m` attribute of
/// `<a class="iusc">`, with murl (original image), turl (thumbnail), purl
/// (source page), t (title) and desc. Decoding the attribute is normally done
/// by the HTML parser; the explicit replacement keeps malformed/double-escaped
/// payloads usable.
fn decode_bing_entities(s: &str) -> String {
    s.replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&amp;", "&")
}

fn parse_bing_images(body: &str) -> Vec<SearchResultItem> {
    let document = scraper::Html::parse_document(body);
    let Ok(selector) = scraper::Selector::parse("a.iusc") else {
        return Vec::new();
    };
    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for el in document.select(&selector) {
        let Some(raw) = el.value().attr("m") else { continue };
        let decoded = decode_bing_entities(raw);
        let Ok(v) = serde_json::from_str::<Value>(&decoded) else { continue };
        let murl = v.get("murl").and_then(|x| x.as_str()).unwrap_or("").trim().to_string();
        let turl = v.get("turl").and_then(|x| x.as_str()).unwrap_or("").trim().to_string();
        let image = if murl.starts_with("http") { murl } else { turl };
        if image.is_empty() || !seen.insert(image.clone()) {
            continue;
        }
        out.push(SearchResultItem {
            title: v.get("t").and_then(|x| x.as_str()).unwrap_or("").to_string(),
            snippet: v.get("desc").and_then(|x| x.as_str()).unwrap_or("").to_string(),
            link: v.get("purl").and_then(|x| x.as_str()).unwrap_or("").to_string(),
            image: Some(image),
            metadata: Some(v),
        });
        if out.len() >= 20 {
            break;
        }
    }
    out
}

/// Keyless image-search fallback. Bing's image endpoint answers without an API
/// key and is reachable from mainland China; it covers titles that no poster
/// database indexes (short dramas, games, audio dramas, ...). Paid engines
/// still run first because their relevance is better.
#[command]
async fn bing_image_search(
    query: String,
    config: Option<FetchPageConfig>,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let q = query.trim();
    if q.is_empty() {
        return Ok("[]".to_string());
    }
    let url = format!(
        "https://cn.bing.com/images/search?q={}&form=HDRSC2&first=1",
        urlencoding::encode(q)
    );
    let local = config.and_then(|c| client_with_proxy(c.proxy_url, c.use_system_proxy));
    let client = local.as_ref().unwrap_or(&state.direct_client);
    let fut = client.get(&url).headers(bing_request_headers()).send();
    let resp = match tokio::time::timeout(std::time::Duration::from_secs(12), fut).await {
        Ok(Ok(r)) => r,
        Ok(Err(e)) => return Err(e.to_string()),
        Err(_) => return Err("Bing image search timed out".to_string()),
    };
    if !resp.status().is_success() {
        return Err(format!("Bing image search HTTP {}", resp.status()));
    }
    let body = resp.text().await.unwrap_or_default();
    let items = parse_bing_images(&body);
    serde_json::to_string(&items).map_err(|e| e.to_string())
}

#[command]
async fn fetch_og_image(url: String, config: Option<FetchPageConfig>, state: State<'_, AppState>) -> Result<String, String> {
    let target = url.trim().to_string();
    if target.is_empty() {
        return Ok(serde_json::json!({ "ok": false, "error": "empty url" }).to_string());
    }

    let (proxy_url, use_system_proxy) = config
        .as_ref()
        .map(|c| (c.proxy_url.clone(), c.use_system_proxy))
        .unwrap_or((None, None));

    let local_client = client_with_proxy(proxy_url, use_system_proxy);
    let client = local_client.as_ref().unwrap_or(&state.proxy_client);

    let fut = client.get(&target).send();
    let resp = match tokio::time::timeout(std::time::Duration::from_secs(12), fut).await {
        Ok(Ok(r)) => r,
        Ok(Err(e)) => {
            return Ok(serde_json::json!({ "ok": false, "url": target, "error": e.to_string() }).to_string());
        }
        Err(_) => {
            return Ok(serde_json::json!({ "ok": false, "url": target, "error": "timeout" }).to_string());
        }
    };

    let status = resp.status().as_u16();
    if !resp.status().is_success() {
        let text = resp.text().await.unwrap_or_default();
        return Ok(serde_json::json!({ "ok": false, "url": target, "status": status, "error": text }).to_string());
    }

    let body = resp.text().await.unwrap_or_default();
    if let Some(img) = extract_meta_image(&body) {
        let abs = resolve_url(&target, &img);
        if !abs.is_empty() {
            return Ok(serde_json::json!({ "ok": true, "url": target, "image": abs }).to_string());
        }
    }

    Ok(serde_json::json!({ "ok": false, "url": target }).to_string())
}


/// Search credentials may hold several keys separated by ';' / '；' — the UI
/// advertises key rotation, so split them and try each one in turn.
fn split_search_keys(raw: Option<&str>) -> Vec<String> {
    raw.map(|v| {
        v.split([';', '；'])
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .collect()
    })
    .unwrap_or_default()
}

/// Runs `attempt` for each key until one returns results. A successful but empty
/// response outranks a later key's error, since the provider accepted that key.
async fn search_with_key_rotation<F, Fut>(keys: Vec<String>, attempt: F) -> Result<Vec<SearchResultItem>, String>
where
    F: Fn(String) -> Fut,
    Fut: std::future::Future<Output = Result<Vec<SearchResultItem>, String>>,
{
    let mut accepted_empty = false;
    let mut last_err: Option<String> = None;
    for key in keys {
        match attempt(key).await {
            Ok(items) if !items.is_empty() => return Ok(items),
            Ok(_) => accepted_empty = true,
            Err(e) => last_err = Some(e),
        }
    }
    if accepted_empty {
        return Ok(Vec::new());
    }
    match last_err {
        Some(e) => Err(e),
        None => Ok(Vec::new()),
    }
}

#[command]
async fn web_search(query: String, config: SearchConfig, state: State<'_, AppState>) -> Result<String, String> {
    println!("Rust web_search called. Provider: {}, Type: {:?}", config.provider, config.search_type);
    
    // Choose HTTP client. A client for the configured proxy is kept in the
    // app state: one used to be built per request, so none of a search's
    // requests could reuse the previous one's connection, and every request
    // paid a fresh TCP + TLS handshake through the proxy.
    let local_client = match proxy_config_key(config.proxy_url.as_deref(), config.use_system_proxy)
    {
        Some(key) => {
            let mut cache = state.route_clients.write().await;
            cached_or_insert(&mut cache, &key, || {
                client_with_proxy(config.proxy_url.clone(), config.use_system_proxy)
            })
        }
        None => None,
    };
    let client = local_client.as_ref().unwrap_or(&state.proxy_client);
    let search_type = config.search_type.as_deref();

    fn clean_opt(v: Option<&str>) -> Option<&str> {
        let s = v?.trim();
        if s.is_empty() {
            return None;
        }
        let l = s.to_ascii_lowercase();
        if l == "undefined" || l == "null" {
            return None;
        }
        Some(s)
    }

    let api_key = clean_opt(config.api_key.as_deref());
    let cx = clean_opt(config.cx.as_deref());
    let user = clean_opt(config.user.as_deref());
    let api_keys = split_search_keys(api_key);

    let now_ms = unix_ms_now();
    let cache_key = format!(
        "p={};t={};cx={};u={};q={}",
        config.provider,
        search_type.unwrap_or("text"),
        cx.unwrap_or(""),
        user.unwrap_or(""),
        query.trim()
    );
    {
        let guard = state.search_cache.read().await;
        if let Some(hit) = guard.get(&cache_key) {
            if now_ms.saturating_sub(hit.ts_ms) <= search_cache_ttl_ms(&hit.payload) {
                return Ok(hit.payload.clone());
            }
        }
    }
    
    let result = match config.provider.as_str() {
        "vertex" => {
            if search_type == Some("image") {
                // Vertex AI Search has no image-search variant; the caller's
                // poster chain falls through to the other engines.
                Ok(Vec::new())
            } else {
                let project = clean_opt(config.project.as_deref());
                let engine = clean_opt(config.engine.as_deref());
                let location = clean_opt(config.location.as_deref()).unwrap_or("global");
                match (project, engine) {
                    (Some(project), Some(engine)) if !api_keys.is_empty() => {
                        search_with_key_rotation(api_keys.clone(), |key| {
                            let q = query.as_str();
                            async move { vertex_search(client, q, &key, project, engine, location).await.map_err(|e| e.to_string()) }
                        }).await
                    }
                    // Not fully configured: fall through to the keyless engine.
                    _ => duckduckgo_search(client, &query, &state.ddg_html).await.map_err(|e| e.to_string()),
                }
            }
        },
        "serper" => {
            if api_keys.is_empty() {
                if search_type == Some("image") {
                    Ok(Vec::new())
                } else {
                    duckduckgo_search(client, &query, &state.ddg_html).await.map_err(|e| e.to_string())
                }
            } else {
                search_with_key_rotation(api_keys.clone(), |key| {
                    let q = query.as_str();
                    async move { serper_search(client, q, &key, search_type).await.map_err(|e| e.to_string()) }
                }).await
            }
        },
        "yandex" => {
            if search_type == Some("image") {
                return Err("Yandex image search not supported".to_string());
            }
            if let Some(user) = user {
                if api_keys.is_empty() {
                    duckduckgo_search(client, &query, &state.ddg_html).await.map_err(|e| e.to_string())
                } else {
                    let yandex_client = &state.direct_client;
                    search_with_key_rotation(api_keys.clone(), |key| {
                        let q = query.as_str();
                        async move { yandex_search(yandex_client, q, user, &key).await.map_err(|e| e.to_string()) }
                    }).await
                }
            } else {
                duckduckgo_search(client, &query, &state.ddg_html).await.map_err(|e| e.to_string())
            }
        },
        "deepseek" => {
            if api_keys.is_empty() {
                if search_type == Some("image") {
                    Ok(Vec::new())
                } else {
                    duckduckgo_search(client, &query, &state.ddg_html).await.map_err(|e| e.to_string())
                }
            } else {
                search_with_key_rotation(api_keys.clone(), |key| {
                    let q = query.as_str();
                    async move { deepseek_search(client, q, &key, search_type).await.map_err(|e| e.to_string()) }
                }).await
            }
        },
        "duckduckgo" => duckduckgo_search(client, &query, &state.ddg_html).await.map_err(|e| e.to_string()),
        _ => Err("Unsupported search provider".into()),
    };
    let result: Result<Vec<SearchResultItem>, String> = result.map_err(|e| e.to_string());

    match result {
        Ok(items) => {
            let payload = serde_json::to_string(&items).map_err(|e| e.to_string())?;
            {
                let mut guard = state.search_cache.write().await;
                guard.insert(cache_key, SearchCacheEntry { ts_ms: now_ms, payload: payload.clone() });
                if guard.len() > SEARCH_CACHE_MAX_ENTRIES {
                    let cutoff = now_ms.saturating_sub(SEARCH_CACHE_TTL_MS);
                    guard.retain(|_, v| v.ts_ms >= cutoff);
                    while guard.len() > SEARCH_CACHE_MAX_ENTRIES {
                        if let Some(k) = guard.keys().next().cloned() {
                            guard.remove(&k);
                        } else {
                            break;
                        }
                    }
                }
            }
            Ok(payload)
        },
        Err(msg) => {
            let provider = config.provider.clone();
            if search_type != Some("image")
                && config.provider.as_str() != "duckduckgo"
                && !msg.contains("429")
                && !msg.to_lowercase().contains("quota exceeded")
            {
                if let Ok(items) = duckduckgo_search(client, &query, &state.ddg_html).await {
                    let payload = serde_json::to_string(&items).map_err(|e| e.to_string())?;
                    {
                        let mut guard = state.search_cache.write().await;
                        guard.insert(cache_key, SearchCacheEntry { ts_ms: now_ms, payload: payload.clone() });
                    }
                    return Ok(payload);
                }
            }
            println!("Search error (Provider: {}): {}", provider, msg);
            Err(format!("Search failed: {}", msg))
        }
    }
}

#[command]
async fn test_search_provider(config: SearchConfig, state: State<'_, AppState>) -> Result<String, String> {
    let start = std::time::Instant::now();
    
    // Use dynamic client based on config (like web_search)
    let local_client = client_with_proxy(config.proxy_url.clone(), config.use_system_proxy);
    let client = local_client.as_ref().unwrap_or(&state.proxy_client);

    let q = "test";
    let res = match config.provider.as_str() {
        "vertex" => {
            let location = config.location.as_deref().map(|s| s.trim()).filter(|s| !s.is_empty()).unwrap_or("global");
            if let (Some(key), Some(project), Some(engine)) = (&config.api_key, &config.project, &config.engine) {
                vertex_search(client, q, key, project, engine, location).await
            } else { Err("Missing Vertex AI Search API Key, Project ID or Engine ID".into()) }
        },
        "serper" => {
            if let Some(key) = &config.api_key {
                serper_search(client, q, key, Some("text")).await
            } else { Err("Missing Serper API Key".into()) }
        },
        "yandex" => {
            if let (Some(key), Some(user)) = (&config.api_key, &config.user) {
                yandex_search(&state.direct_client, q, user, key).await
            } else { Err("Missing Yandex API Key or User".into()) }
        },
        "deepseek" => {
            if let Some(key) = &config.api_key {
                deepseek_search(client, q, key, Some("text")).await
            } else { Err("Missing DeepSeek API Key".into()) }
        },
        _ => Err("Unsupported search provider".into()),
    };
    let elapsed = start.elapsed().as_millis() as u64;
    match res {
        Ok(items) => {
            let body = serde_json::json!({
                "ok": true,
                "latency_ms": elapsed,
                "provider": config.provider,
                "count": items.len()
            });
            Ok(body.to_string())
        },
        Err(e) => {
            let body = serde_json::json!({
                "ok": false,
                "latency_ms": elapsed,
                "provider": config.provider,
                "error": e.to_string()
            });
            Ok(body.to_string())
        }
    }
}

#[command]
async fn test_omdb(api_key: String, state: State<'_, AppState>) -> Result<String, String> {
    let start = std::time::Instant::now();
    let url = format!("https://www.omdbapi.com/?t={}&y={}&apikey={}", urlencoding::encode("Inception"), urlencoding::encode("2010"), urlencoding::encode(&api_key));
    let resp = state.direct_client.get(&url).send().await.map_err(|e| e.to_string())?;
    let elapsed = start.elapsed().as_millis() as u64;
    let ok = resp.status().is_success();
    let status = resp.status().as_u16();
    let mut poster = String::new();
    if ok {
        if let Ok(v) = resp.json::<Value>().await {
            poster = v.get("Poster").and_then(|x| x.as_str()).unwrap_or("").to_string();
        }
    }
    let body = serde_json::json!({
        "ok": ok,
        "status": status,
        "latency_ms": elapsed,
        "poster": poster
    });
    Ok(body.to_string())
}

#[command]
async fn clear_search_cache(state: State<'_, AppState>) -> Result<(), String> {
    state.search_cache.write().await.clear();
    // An explicit "try again": probe the HTML endpoint on the next request
    // instead of waiting out the cool-down.
    lock_circuit(&state.ddg_html).blocked_until_ms = 0;
    Ok(())
}

#[command]
async fn wiki_pageimages(title: String, lang_zh: bool, state: State<'_, AppState>) -> Result<String, String> {
    let base = if lang_zh { "https://zh.wikipedia.org/w/api.php" } else { "https://en.wikipedia.org/w/api.php" };
    let url = format!(
        "{}?action=query&prop=pageimages&piprop=thumbnail|original&pithumbsize=1024&format=json&titles={}",
        base,
        urlencoding::encode(&title)
    );
    let fut1 = state.direct_client.get(&url).send();
    let try_direct = tokio::time::timeout(std::time::Duration::from_secs(8), fut1).await;
    if let Ok(Ok(resp)) = try_direct {
        let body = resp.text().await.map_err(|e| e.to_string())?;
        return Ok(body);
    }
    let fut2 = state.proxy_client.get(&url).send();
    let resp2 = tokio::time::timeout(std::time::Duration::from_secs(12), fut2)
        .await
        .map_err(|_| "Timeout".to_string())?
        .map_err(|e| e.to_string())?;
    let body2 = resp2.text().await.map_err(|e| e.to_string())?;
    Ok(body2)
}

/// Bound a single reqwest await (headers or body) when a timeout is set.
async fn with_request_timeout<T, F>(fut: F, timeout_ms: Option<u64>) -> Result<T, String>
where
    F: std::future::Future<Output = Result<T, reqwest::Error>>,
{
    match timeout_ms {
        Some(ms) if ms > 0 => tokio::time::timeout(std::time::Duration::from_millis(ms), fut)
            .await
            .map_err(|_| format!("AI request timed out after {} ms", ms))?
            .map_err(|e| format!("Request failed: {}", e)),
        _ => fut.await.map_err(|e| format!("Request failed: {}", e)),
    }
}

#[command]
async fn ai_chat(messages: Vec<Value>, temperature: Option<f32>, tools: Option<Value>, tool_choice: Option<Value>, extra_body: Option<Value>, timeout_ms: Option<u64>, config: AIChatConfig, state: State<'_, AppState>) -> Result<String, String> {
    let start = std::time::Instant::now();
    let api_key = config.api_key.ok_or("Missing API Key")?;
    let raw_base = config.base_url.unwrap_or("https://api.moonshot.cn/v1".to_string());
    let mut base_url = raw_base.trim().trim_end_matches(')').trim_matches('"').trim_matches('\'').to_string();
    if base_url.is_empty() { base_url = "https://api.moonshot.cn/v1".to_string(); }
    let is_google_openai = base_url.contains("/openai/");
    let has_v1 = base_url.ends_with("/v1") || base_url.contains("/v1/");
    let need_v1 = (base_url.contains("openai.com") || base_url.contains("mistral.ai") || base_url.contains("moonshot.cn")) && !is_google_openai && !has_v1;
    if need_v1 {
        if base_url.ends_with('/') { base_url.push_str("v1"); } else { base_url.push_str("/v1"); }
    }
    
    // INTELLIGENT CLIENT SELECTION
    // If the URL contains "api.moonshot.cn" or other domestic domains, use direct_client.
    // Otherwise, use proxy_client (e.g. OpenAI).
    let use_direct = base_url.contains("moonshot.cn")
        || base_url.contains("aliyun")
        || base_url.contains("baidu")
        || base_url.contains("deepseek")
        || base_url.contains("volcengine")
        || base_url.contains("tencent")
        || base_url.contains("xiaomimimo.com")
        || base_url.contains("bigmodel.cn")
        || base_url.contains("localhost")
        || base_url.contains("127.0.0.1");
        
    // Optional override via proxy_url
    let local_client = client_with_proxy(config.proxy_url.clone(), config.use_system_proxy);
    let client = if let Some(c) = local_client.as_ref() {
        c
    } else if use_direct {
        &state.direct_client
    } else {
        &state.proxy_client
    };
    
    let client_type = if use_direct { "Direct" } else { "Proxy" };

    let model = config.model.unwrap_or("moonshot-v1-8k".to_string());
    
    let mut body = serde_json::json!({
        "model": model,
        "messages": messages,
    });
    // Reasoning-only models reject the sampling temperature entirely, so the
    // frontend omits it for them (None) and the provider default applies.
    if let Some(t) = temperature {
        body["temperature"] = serde_json::json!(t);
    }
    if let Some(eb) = extra_body {
        if let Some(obj) = eb.as_object() {
            for (k, v) in obj {
                body[k] = v.clone();
            }
        }
    }
    if let Some(t) = tools {
        body["tools"] = t;
        // The frontend may force a named tool (e.g. web_search) for the first
        // search round; "auto" stays the default when it doesn't.
        body["tool_choice"] = tool_choice.unwrap_or(serde_json::Value::String("auto".to_string()));
    }

    let url = if base_url.ends_with('/') {
        format!("{}chat/completions", base_url)
    } else {
        format!("{}/chat/completions", base_url)
    };

    println!("AI Request Start: {} (Client: {})", url, client_type);

    // Force IPv4 if possible to avoid IPv6 timeouts on some networks
    let max_retries = 3;
    for attempt in 0..max_retries {
        let request = client.post(&url)
            .header("Authorization", format!("Bearer {}", api_key))
            .header("Content-Type", "application/json")
            .json(&body);
        let resp = with_request_timeout(request.send(), timeout_ms).await?;

        println!("AI Request Sent (Headers Received), Duration: {:?}", start.elapsed());

        if resp.status().is_success() {
            // Capture status before consuming response
            let _status_ok = resp.status().as_u16();
            // Read bytes once; on failure, treat as transient and retry
            match with_request_timeout(resp.bytes(), timeout_ms).await {
                Ok(body_bytes) => {
                    match serde_json::from_slice::<Value>(&body_bytes) {
                        Ok(json_resp) => {
                            println!("AI Request Complete (JSON bytes), Total Duration: {:?}", start.elapsed());
                            return Ok(json_resp.to_string());
                        },
                        Err(parse_err) => {
                            println!("AI Response not JSON (bytes), wrapping as text. Err: {}", parse_err);
                            let body_text = String::from_utf8_lossy(&body_bytes).to_string();
                            let fallback = serde_json::json!({
                                "choices": [ { "message": { "content": body_text } } ]
                            });
                            return Ok(fallback.to_string());
                        }
                    }
                },
                Err(read_err) => {
                    if attempt < max_retries - 1 {
                        let delay_ms = 2000u64 * (1u64 << attempt);
                        println!("Body read failed. Backing off for {} ms before retry {}... Err: {}", delay_ms, attempt + 2, read_err);
                        tokio::time::sleep(std::time::Duration::from_millis(delay_ms)).await;
                        continue;
                    }
                    return Err(format!("Failed to read body bytes: {}", read_err));
                }
            }
        } else {
            let status = resp.status().as_u16();
            let err_body = match with_request_timeout(resp.bytes(), timeout_ms).await {
                Ok(b) => String::from_utf8_lossy(&b).to_string(),
                Err(_) => String::new(),
            };
            if (status == 429 || (500u16..600u16).contains(&status)) && attempt < max_retries - 1 {
                let delay_ms = 2000u64 * (1u64 << attempt); // 2000, 4000, 8000
                let reason = if status == 429 { "Rate limited (429)" } else { "Server error (5xx)" };
                println!("{} Backing off for {} ms before retry {}...", reason, delay_ms, attempt + 2);
                tokio::time::sleep(std::time::Duration::from_millis(delay_ms)).await;
                continue;
            }
            return Err(format!("API Error ({}): {}", status, err_body));
        }
    }

    Err("API Error: exceeded retries".to_string())
}

/// Streaming variant of `ai_chat`: emits `{type:"delta",text}` events through
/// the Tauri channel as SSE chunks arrive, then a final `{type:"done",fullText}`.
/// Mirrors ai_chat's URL normalization and client selection, minus tool support
/// (character chat runs with search disabled).
#[command]
async fn ai_chat_stream(
    messages: Vec<Value>,
    temperature: Option<f32>,
    extra_body: Option<Value>,
    config: AIChatConfig,
    on_event: tauri::ipc::Channel<Value>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let api_key = config.api_key.ok_or("Missing API Key")?;
    let raw_base = config.base_url.unwrap_or("https://api.moonshot.cn/v1".to_string());
    let mut base_url = raw_base.trim().trim_end_matches(')').trim_matches('"').trim_matches('\'').to_string();
    if base_url.is_empty() { base_url = "https://api.moonshot.cn/v1".to_string(); }
    let is_google_openai = base_url.contains("/openai/");
    let has_v1 = base_url.ends_with("/v1") || base_url.contains("/v1/");
    let need_v1 = (base_url.contains("openai.com") || base_url.contains("mistral.ai") || base_url.contains("moonshot.cn")) && !is_google_openai && !has_v1;
    if need_v1 {
        if base_url.ends_with('/') { base_url.push_str("v1"); } else { base_url.push_str("/v1"); }
    }

    let use_direct = base_url.contains("moonshot.cn")
        || base_url.contains("aliyun")
        || base_url.contains("baidu")
        || base_url.contains("deepseek")
        || base_url.contains("volcengine")
        || base_url.contains("tencent")
        || base_url.contains("xiaomimimo.com")
        || base_url.contains("bigmodel.cn")
        || base_url.contains("localhost")
        || base_url.contains("127.0.0.1");

    let local_client = client_with_proxy(config.proxy_url.clone(), config.use_system_proxy);
    let client = if let Some(c) = local_client.as_ref() {
        c
    } else if use_direct {
        &state.direct_client
    } else {
        &state.proxy_client
    };

    let model = config.model.unwrap_or("moonshot-v1-8k".to_string());
    let mut body = serde_json::json!({
        "model": model,
        "messages": messages,
        "stream": true,
    });
    if let Some(t) = temperature {
        body["temperature"] = serde_json::json!(t);
    }
    if let Some(eb) = extra_body {
        if let Some(obj) = eb.as_object() {
            for (k, v) in obj {
                body[k] = v.clone();
            }
        }
    }

    let url = if base_url.ends_with('/') {
        format!("{}chat/completions", base_url)
    } else {
        format!("{}/chat/completions", base_url)
    };

    // Retry only while nothing has been forwarded: once deltas reached the UI,
    // a retry would duplicate partial output.
    let max_retries = 3;
    for attempt in 0..max_retries {
        let resp = match client
            .post(&url)
            .header("Authorization", format!("Bearer {}", api_key))
            .header("Content-Type", "application/json")
            .json(&body)
            .send()
            .await
        {
            Ok(r) => r,
            Err(e) => {
                if attempt < max_retries - 1 {
                    let delay_ms = 2000u64 * (1u64 << attempt);
                    tokio::time::sleep(std::time::Duration::from_millis(delay_ms)).await;
                    continue;
                }
                return Err(format!("Request failed: {}", e));
            }
        };

        if !resp.status().is_success() {
            let status = resp.status().as_u16();
            let err_body = match resp.bytes().await {
                Ok(b) => String::from_utf8_lossy(&b).to_string(),
                Err(_) => String::new(),
            };
            if (status == 429 || (500u16..600u16).contains(&status)) && attempt < max_retries - 1 {
                let delay_ms = 2000u64 * (1u64 << attempt);
                println!("Stream request {} ({}). Backing off {} ms...", status, err_body, delay_ms);
                tokio::time::sleep(std::time::Duration::from_millis(delay_ms)).await;
                continue;
            }
            return Err(format!("API Error ({}): {}", status, err_body));
        }

        let is_sse = resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .map(|v| v.contains("text/event-stream"))
            .unwrap_or(false);

        let mut full = String::new();
        if !is_sse {
            // Provider ignored stream=true; deliver the body in one shot.
            let bytes = resp.bytes().await.map_err(|e| e.to_string())?;
            let text = match serde_json::from_slice::<Value>(&bytes) {
                Ok(v) => v["choices"][0]["message"]["content"].as_str().unwrap_or_default().to_string(),
                Err(_) => String::from_utf8_lossy(&bytes).to_string(),
            };
            if !text.is_empty() {
                on_event
                    .send(serde_json::json!({ "type": "delta", "text": text }))
                    .map_err(|e| e.to_string())?;
                full.push_str(&text);
            }
        } else {
            let mut resp = resp;
            let mut buf: Vec<u8> = Vec::new();
            loop {
                let chunk = match resp.chunk().await {
                    Ok(Some(c)) => c,
                    Ok(None) => break,
                    Err(e) => {
                        let msg = format!("Stream interrupted: {}", e);
                        let _ = on_event.send(serde_json::json!({ "type": "error", "message": msg }));
                        return Err(msg);
                    }
                };
                buf.extend_from_slice(&chunk);
                while let Some(pos) = buf.iter().position(|&b| b == b'\n') {
                    let line_bytes: Vec<u8> = buf.drain(..=pos).collect();
                    let line = String::from_utf8_lossy(&line_bytes).trim_end().to_string();
                    if line.is_empty() || line.starts_with(':') {
                        continue;
                    }
                    let data = match line.strip_prefix("data:") {
                        Some(d) => d.trim(),
                        None => continue,
                    };
                    if data == "[DONE]" {
                        continue;
                    }
                    if let Ok(v) = serde_json::from_str::<Value>(data) {
                        let text = v["choices"][0]["delta"]["content"].as_str().unwrap_or("");
                        if !text.is_empty() {
                            full.push_str(text);
                            on_event
                                .send(serde_json::json!({ "type": "delta", "text": text }))
                                .map_err(|e| e.to_string())?;
                        }
                    }
                }
            }
        }

        on_event
            .send(serde_json::json!({ "type": "done", "fullText": full }))
            .map_err(|e| e.to_string())?;
        return Ok(());
    }

    Err("API Error: exceeded retries".to_string())
}

// --- DeepSeek tool endpoints (Files API / ASR / TTS) ---
//
// These paths are documented against the bare host root (/files,
// /v1/tools/asr, /v1/tools/tts), so strip any /v1 suffix the configured base
// URL carries before re-appending the documented paths.
fn deepseek_tool_root(config: &AIChatConfig) -> String {
    let raw = config
        .base_url
        .clone()
        .unwrap_or_else(|| "https://api.deepseek.com".to_string());
    let mut base = raw
        .trim()
        .trim_matches('"')
        .trim_matches('\'')
        .trim_end_matches('/')
        .to_string();
    if base.is_empty() {
        base = "https://api.deepseek.com".to_string();
    }
    if base.ends_with("/v1") {
        base.truncate(base.len() - 3);
    }
    base
}

#[command]
async fn ai_upload_file(
    file_b64: String,
    file_name: String,
    purpose: String,
    config: AIChatConfig,
    state: State<'_, AppState>,
) -> Result<Value, String> {
    let api_key = config.api_key.clone().ok_or("Missing API Key")?;
    let root = deepseek_tool_root(&config);
    let bytes = BASE64_STANDARD
        .decode(file_b64)
        .map_err(|e| format!("Invalid file data: {}", e))?;
    // DeepSeek requires the purpose field to precede the file field.
    let form = reqwest::multipart::Form::new()
        .text("purpose", purpose)
        .part(
            "file",
            reqwest::multipart::Part::bytes(bytes).file_name(file_name),
        );
    let local_client = client_with_proxy(config.proxy_url.clone(), config.use_system_proxy);
    let client = local_client.as_ref().unwrap_or(&state.direct_client);
    let resp = client
        .post(format!("{}/files", root))
        .header("Authorization", format!("Bearer {}", api_key))
        .multipart(form)
        .send()
        .await
        .map_err(|e| format!("Upload failed: {}", e))?;
    let status = resp.status().as_u16();
    let body = resp.text().await.map_err(|e| e.to_string())?;
    if (200..300).contains(&status) {
        serde_json::from_str::<Value>(&body)
            .map_err(|e| format!("Unexpected upload response: {}", e))
    } else {
        Err(format!(
            "Upload failed ({}): {}",
            status,
            body.chars().take(300).collect::<String>()
        ))
    }
}

#[command]
async fn ai_asr(
    audio_b64: String,
    file_name: String,
    config: AIChatConfig,
    state: State<'_, AppState>,
) -> Result<Value, String> {
    let api_key = config.api_key.clone().ok_or("Missing API Key")?;
    let root = deepseek_tool_root(&config);
    let bytes = BASE64_STANDARD
        .decode(audio_b64)
        .map_err(|e| format!("Invalid audio data: {}", e))?;
    let form = reqwest::multipart::Form::new().part(
        "file",
        reqwest::multipart::Part::bytes(bytes).file_name(file_name),
    );
    let local_client = client_with_proxy(config.proxy_url.clone(), config.use_system_proxy);
    let client = local_client.as_ref().unwrap_or(&state.direct_client);
    let resp = client
        .post(format!("{}/v1/tools/asr", root))
        .header("Authorization", format!("Bearer {}", api_key))
        .multipart(form)
        .send()
        .await
        .map_err(|e| format!("Speech recognition failed: {}", e))?;
    let status = resp.status().as_u16();
    let body = resp.text().await.map_err(|e| e.to_string())?;
    if (200..300).contains(&status) {
        serde_json::from_str::<Value>(&body)
            .map_err(|e| format!("Unexpected ASR response: {}", e))
    } else {
        Err(format!(
            "Speech recognition failed ({}): {}",
            status,
            body.chars().take(300).collect::<String>()
        ))
    }
}

#[command]
async fn ai_tts(
    text: String,
    voice_id: Option<String>,
    config: AIChatConfig,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let api_key = config.api_key.clone().ok_or("Missing API Key")?;
    let root = deepseek_tool_root(&config);
    let body = serde_json::json!({
        "text": text,
        "voice_id": voice_id.unwrap_or_else(|| "stella".to_string()),
        "format": "wav",
        "filter_markdown": true,
    });
    let local_client = client_with_proxy(config.proxy_url.clone(), config.use_system_proxy);
    let client = local_client.as_ref().unwrap_or(&state.direct_client);
    let resp = client
        .post(format!("{}/v1/tools/tts", root))
        .header("Authorization", format!("Bearer {}", api_key))
        .header("Content-Type", "application/json")
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("Speech synthesis failed: {}", e))?;
    let status = resp.status().as_u16();
    let bytes = resp.bytes().await.map_err(|e| e.to_string())?;
    if !(200..300).contains(&status) {
        return Err(format!(
            "Speech synthesis failed ({}): {}",
            status,
            String::from_utf8_lossy(&bytes)
                .chars()
                .take(300)
                .collect::<String>()
        ));
    }
    // A non-WAV payload means the API returned a JSON error with a 2xx-ish
    // envelope or an empty body — surface it instead of playing silence.
    if bytes.len() < 4 || &bytes[..4] != b"RIFF" {
        return Err(format!(
            "Speech synthesis returned no audio: {}",
            String::from_utf8_lossy(&bytes)
                .chars()
                .take(300)
                .collect::<String>()
        ));
    }
    Ok(BASE64_STANDARD.encode(&bytes))
}

#[command]
async fn test_proxy(config: ProxyTestConfig, state: State<'_, AppState>) -> Result<String, String> {
    let url = config
        .url
        .unwrap_or_else(|| "https://www.google.com/generate_204".to_string());

    let start = std::time::Instant::now();

    // Build optional client with explicit proxy
    let local_client = client_with_proxy(config.proxy_url.clone(), config.use_system_proxy);

    let client = local_client.as_ref().unwrap_or(&state.proxy_client);

    let resp = client
        .get(&url)
        .send()
        .await
        .map_err(|e| format!("Proxy request failed: {}", e))?;

    let elapsed = start.elapsed().as_millis() as u64;
    let ok = resp.status().is_success();
    let status = resp.status().as_u16();

    let body = serde_json::json!({
        "ok": ok,
        "status": status,
        "latency_ms": elapsed,
        "url": url,
    });
    Ok(body.to_string())
}

// --- AI IO log persistence -------------------------------------------------
// The frontend keeps AI/search IO logs in memory only (200 entries, lost on
// restart). It mirrors every entry here as JSONL so runs can be diagnosed
// post-mortem from <app_data_dir>/logs/ai_io.jsonl (one .1 backup on rotation).

const IO_LOG_MAX_BYTES: u64 = 10 * 1024 * 1024;
const IO_LOG_FILE: &str = "ai_io.jsonl";

pub fn append_io_log_line(dir: &std::path::Path, line: &str, max_bytes: u64) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    let path = dir.join(IO_LOG_FILE);
    if let Ok(meta) = std::fs::metadata(&path) {
        if meta.len() > max_bytes {
            let _ = std::fs::rename(&path, dir.join(format!("{}.1", IO_LOG_FILE)));
        }
    }
    let mut f = std::fs::OpenOptions::new().create(true).append(true).open(&path)?;
    use std::io::Write;
    f.write_all(line.as_bytes())?;
    f.write_all(b"\n")?;
    Ok(())
}

#[command]
fn append_io_log(entry: String, app_handle: AppHandle) -> Result<(), String> {
    // Re-serialize through serde: the file stays strictly one-JSON-per-line
    // even if a caller ever sends something malformed.
    let value: Value = serde_json::from_str(&entry).map_err(|e| format!("invalid io log entry: {}", e))?;
    let dir = app_handle.path().app_data_dir().map_err(|e| e.to_string())?.join("logs");
    append_io_log_line(&dir, &value.to_string(), IO_LOG_MAX_BYTES).map_err(|e| e.to_string())
}

// --- Database Commands ---

#[command]
fn save_ai_config(config: AIConfig, db: State<Arc<Database>>) -> Result<(), String> {
    db.save_configs(Some(config), None)
}

#[command]
fn save_theme_config(config: ThemeConfig, db: State<Arc<Database>>) -> Result<(), String> {
    db.save_configs(None, Some(config))
}

#[command]
fn get_app_configs(db: State<Arc<Database>>) -> Result<(Option<AIConfig>, Option<ThemeConfig>), String> {
    db.get_configs()
}

#[command]
fn get_collection(username: String, db: State<Arc<Database>>) -> Result<Vec<MediaItem>, String> {
    db.get_all_for_user(&username)
}

#[command]
fn save_item(username: String, item: MediaItem, db: State<Arc<Database>>) -> Result<(), String> {
    db.add_item_for_user(&username, item)
}

#[command]
fn remove_item(username: String, id: String, db: State<Arc<Database>>) -> Result<(), String> {
    db.remove_item_for_user(&username, &id)
}

#[command]
fn import_collection(username: String, items: Vec<MediaItem>, db: State<Arc<Database>>) -> Result<(), String> {
    db.import_for_user(&username, items)
}

#[command]
fn reorder_collection(username: String, ids: Vec<String>, db: State<Arc<Database>>) -> Result<(), String> {
    db.reorder_items_for_user(&username, ids)
}

#[command]
fn get_characters(username: String, db: State<Arc<Database>>) -> Result<Vec<DistilledCharacter>, String> {
    db.get_characters_for_user(&username)
}

#[command]
fn save_character(username: String, character: DistilledCharacter, db: State<Arc<Database>>) -> Result<(), String> {
    db.upsert_character_for_user(&username, character)
}

#[command]
fn remove_character(username: String, id: String, db: State<Arc<Database>>) -> Result<(), String> {
    db.remove_character_for_user(&username, &id)
}

#[command]
fn get_chat_sessions(username: String, db: State<Arc<Database>>) -> Result<Vec<ChatSession>, String> {
    db.get_chat_sessions_for_user(&username)
}

#[command]
fn save_chat_session(username: String, session: ChatSession, db: State<Arc<Database>>) -> Result<(), String> {
    db.upsert_chat_session_for_user(&username, session)
}

#[command]
fn remove_chat_session(username: String, id: String, db: State<Arc<Database>>) -> Result<(), String> {
    db.remove_chat_session_for_user(&username, &id)
}


#[command]
fn export_collection(
    username: String,
    target_path: Option<String>,
    redact_sensitive: Option<bool>,
    db: State<Arc<Database>>,
    app: tauri::AppHandle,
) -> Result<String, String> {
    let items = db.get_all_for_user(&username)?;
    let redact = redact_sensitive.unwrap_or(true);
    let mut export_items = Vec::new();
    for mut it in items {
        if redact {
            it.user_review = None;
            it.notification_enabled = None;
        }
        export_items.push(it);
    }

    let out_path = if let Some(path) = target_path {
        std::path::PathBuf::from(path)
    } else {
        let base_dir = app.path()
            .document_dir()
            .map_err(|e| e.to_string())?;
        let out_dir = base_dir.join("MediaTrove").join(&username);
        std::fs::create_dir_all(&out_dir).map_err(|e| e.to_string())?;
        out_dir.join("collection.json")
    };

    if let Some(parent) = out_path.parent() {
        if !parent.exists() {
             std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
    }

    let content = serde_json::to_string_pretty(&export_items).map_err(|e| e.to_string())?;
    std::fs::write(&out_path, content).map_err(|e| e.to_string())?;

    Ok(out_path.to_string_lossy().to_string())
}

#[command]
async fn bangumi_search(query: String, subject_type: Option<u32>, token: Option<String>, state: State<'_, AppState>) -> Result<String, String> {
    let mut url = format!("https://api.bgm.tv/search/subject/{}?responseGroup=large&max_results=30", urlencoding::encode(&query));
    if let Some(t) = subject_type {
        url.push_str(&format!("&type={}", t));
    }

    let mut builder = state.proxy_client.get(&url)
        .header("User-Agent", "MediaTrove/1.0 (https://github.com/liumeteor11/mediatrove)")
        .header("Accept", "application/json");

    if let Some(tok) = token {
        if !tok.is_empty() {
            builder = builder.header("Authorization", format!("Bearer {}", tok));
        }
    }

    let resp = builder.send().await.map_err(|e| e.to_string())?;
    
    if !resp.status().is_success() {
        return Err(format!("Bangumi Error: {}", resp.status()));
    }
    
    let body = resp.text().await.map_err(|e| e.to_string())?;
    Ok(body)
}

#[command]
async fn bangumi_details(id: u64, token: Option<String>, state: State<'_, AppState>) -> Result<String, String> {
    let url = format!("https://api.bgm.tv/v0/subjects/{}", id);
    let mut builder = state.proxy_client.get(&url)
        .header("User-Agent", "MediaTrove/1.0 (https://github.com/liumeteor11/mediatrove)")
        .header("Accept", "application/json");

    if let Some(tok) = token {
        if !tok.is_empty() {
            builder = builder.header("Authorization", format!("Bearer {}", tok));
        }
    }

    let resp = builder.send().await.map_err(|e| e.to_string())?;
    
    if !resp.status().is_success() {
        return Err(format!("Bangumi Error: {}", resp.status()));
    }
    
    let body = resp.text().await.map_err(|e| e.to_string())?;
    Ok(body)
}


#[command]
fn register_user(username: String, password: String, db: State<Arc<Database>>) -> Result<UserPublic, String> {
    let u = username.trim();
    if u.len() < 3 { return Err("Username too short".to_string()); }
    if password.len() < 6 { return Err("Password too short".to_string()); }
    if db.find_user(u).is_some() {
        return Err("USER_EXISTS".to_string());
    }

    let salt = SaltString::generate(&mut OsRng);
    let argon2 = Argon2::default();
    let hash = argon2
        .hash_password(password.as_bytes(), &salt)
        .map_err(|e| e.to_string())?
        .to_string();

    let created_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_secs() as i64;

    let record = UserRecord { username: u.to_string(), password_hash: hash, created_at };
    db.add_user(record)?;
    Ok(UserPublic { username: u.to_string() })
}

#[command]
fn login_user(username: String, password: String, db: State<Arc<Database>>) -> Result<UserPublic, String> {
    let u = username.trim();
    let record = db.find_user(u).ok_or_else(|| "INVALID_CREDENTIALS".to_string())?;

    let parsed = PasswordHash::new(&record.password_hash).map_err(|e| e.to_string())?;
    let argon2 = Argon2::default();
    match argon2.verify_password(password.as_bytes(), &parsed) {
        Ok(_) => Ok(UserPublic { username: u.to_string() }),
        Err(_) => Err("INVALID_CREDENTIALS".to_string()),
    }
}

/// One-time rescue for accounts upgrading from the pre-login era: fold the
/// shared "guest" bucket into the freshly authenticated account. Best-effort
/// from the frontend right after login/register succeeds.
#[tauri::command]
fn migrate_guest_data(username: String, db: State<Arc<Database>>) -> Result<usize, String> {
    let u = username.trim();
    if u.is_empty() || u == "guest" { return Ok(0); }
    db.migrate_guest_data(u)
}

/// Download a poster into the local cache (app_data/posters/{id}.img). The
/// proxy client goes first (TMDB is unreachable from some networks), the
/// direct client follows for sources that don't need one. Images smaller
/// than a real poster are rejected so error pages never get cached.
#[tauri::command]
async fn cache_poster(
    id: String,
    url: String,
    state: State<'_, AppState>,
    db: State<'_, Arc<Database>>,
) -> Result<(), String> {
    let id: String = id.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-').collect();
    if id.is_empty() { return Err("INVALID_POSTER_ID".to_string()); }
    if !url.starts_with("http://") && !url.starts_with("https://") {
        return Err("INVALID_POSTER_URL".to_string());
    }

    let mut last_err = "POSTER_FETCH_FAILED".to_string();
    for client in [&state.proxy_client, &state.direct_client] {
        let outcome = client
            .get(&url)
            .timeout(std::time::Duration::from_secs(20))
            .send()
            .await;
        match outcome {
            Ok(resp) if resp.status().is_success() => match resp.bytes().await {
                Ok(bytes) if bytes.len() > 512 => {
                    let mime = sniff_mime(&bytes);
                    let data_uri = format!("data:{mime};base64,{}", BASE64_STANDARD.encode(&bytes));
                    db.save_poster_data(&id, &data_uri)?;
                    return Ok(());
                }
                Ok(_) => { last_err = "POSTER_TOO_SMALL".to_string(); }
                Err(e) => { last_err = e.to_string(); }
            },
            Ok(resp) => { last_err = format!("POSTER_HTTP_{}", resp.status().as_u16()); }
            Err(e) => { last_err = e.to_string(); }
        }
    }
    Err(last_err)
}

#[derive(serde::Serialize)]
struct PosterPayload {
    b64: String,
    mime: String,
}

#[tauri::command]
fn remove_poster(id: String, db: State<Arc<Database>>) -> Result<(), String> {
    let id: String = id.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-').collect();
    if id.is_empty() { return Err("INVALID_POSTER_ID".to_string()); }
    db.remove_poster_file(&id)
}

#[tauri::command]
fn get_poster_base64(id: String, db: State<Arc<Database>>) -> Result<Option<PosterPayload>, String> {
    let id: String = id.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-').collect();
    match db.read_poster_file(&id)? {
        Some((bytes, mime)) => Ok(Some(PosterPayload {
            b64: BASE64_STANDARD.encode(bytes),
            mime,
        })),
        None => Ok(None),
    }
}

/// Persists a synced poster (data URI from the peer's /sync/data payload).
#[tauri::command]
fn save_poster_data(id: String, data_uri: String, db: State<Arc<Database>>) -> Result<(), String> {
    db.save_poster_data(&id, &data_uri)
}

/// Local forgot-password recovery. Accounts only exist on the device that
/// created them (users live in the local collection.json next to the data),
/// so there is no server to email a reset link — a reset simply re-hashes the
/// password in place and leaves all collection data untouched. The gate is
/// profile separation on a shared machine, not encryption, so this tradeoff
/// is acceptable for a local media tracker.
#[command]
fn reset_user_password(username: String, new_password: String, db: State<Arc<Database>>) -> Result<(), String> {
    let u = username.trim();
    if new_password.len() < 6 { return Err("Password too short".to_string()); }
    if db.find_user(u).is_none() { return Err("USER_NOT_FOUND".to_string()); }

    let salt = SaltString::generate(&mut OsRng);
    let hash = Argon2::default()
        .hash_password(new_password.as_bytes(), &salt)
        .map_err(|e| e.to_string())?
        .to_string();
    db.update_user_password(u, hash)
}

// --- Sync Commands ---

/// Start the LAN sync server in the background (idempotent: the service
/// ignores a second start while it is already running).
fn spawn_sync_server(app: &AppHandle, sync: &sync::SyncService, db: &Arc<Database>) {
    let db = db.clone();
    let sync = sync.clone();
    let app = app.clone();
    // Decoupled callback (same rationale as mcp::NotifyFn): keeps the Tauri
    // AppHandle out of sync.rs so the test binary stays GUI-free.
    let notify: Arc<sync::SyncNotifyFn> = Arc::new(move |username: &str, action: &str| {
        let _ = app.emit(
            "mcp:data-changed",
            serde_json::json!({ "username": username, "action": action }),
        );
    });
    tokio::spawn(async move {
        sync.start_server(db, Some(notify)).await;
    });
}

#[command]
async fn start_sync_server(app: tauri::AppHandle, sync: State<'_, sync::SyncService>, db: State<'_, Arc<Database>>) -> Result<(), String> {
    spawn_sync_server(&app, sync.inner(), db.inner());
    Ok(())
}

/// Generate a short-lived one-time pairing ticket (QR payload / 6-digit code)
/// for quick login from the phone. Also makes sure the LAN server is running
/// and that a persistent pairing code exists — quick pairing must work without
/// the user ever having opened Device Sync before.
#[command]
async fn create_pair_ticket(
    app: tauri::AppHandle,
    username: String,
    sync: State<'_, sync::SyncService>,
    db: State<'_, Arc<Database>>,
) -> Result<sync::PairTicket, String> {
    let username = username.trim().to_string();
    if username.is_empty() {
        return Err("no_user".to_string());
    }
    spawn_sync_server(&app, sync.inner(), db.inner());
    if db.get_sync_token().is_empty() {
        let mut bytes = [0u8; 12];
        rand_core::RngCore::fill_bytes(&mut rand_core::OsRng, &mut bytes);
        db.set_sync_token(format!("MT-{}", hex::encode(bytes)))?;
    }
    Ok(sync.inner().create_pair_ticket(&username))
}

#[derive(Serialize)]
struct PairClaim {
    username: String,
    token: String,
}

/// Phone side of quick pairing: exchange the one-time code shown in the
/// desktop's QR for the account name plus the persistent pairing token.
#[command]
async fn pair_with_peer(peer_ip: String, peer_port: u16, code: String) -> Result<PairClaim, String> {
    // LAN peers must be reached directly: the system proxy (if any) has no
    // route to them (same rationale as sync_with_peer).
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(std::time::Duration::from_secs(30))
        .build()
        .map_err(|e| e.to_string())?;
    let resp = client
        .post(format!("http://{}:{}/sync/pair", peer_ip, peer_port))
        .json(&serde_json::json!({ "code": code.trim() }))
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if resp.status() == reqwest::StatusCode::UNAUTHORIZED {
        return Err("pair_code_invalid".to_string());
    }
    if !resp.status().is_success() {
        return Err(format!("pair_peer_error: {}", resp.status()));
    }
    let body: Value = resp.json().await.map_err(|e| e.to_string())?;
    Ok(PairClaim {
        username: body.get("username").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
        token: body.get("token").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
    })
}

#[command]
fn get_peers(sync: State<'_, sync::SyncService>) -> Result<Vec<sync::PeerInfo>, String> {
    Ok(sync.get_known_peers())
}

#[derive(Serialize)]
struct McpStatus {
    enabled: bool,
    running: bool,
    port: u16,
    username: String,
    endpoint: String,
}

#[command]
fn mcp_get_status(
    db: State<'_, Arc<Database>>,
    mcp: State<'_, McpState>,
) -> Result<McpStatus, String> {
    let cfg = db.get_mcp_config().unwrap_or_default();
    let running = mcp.running.load(std::sync::atomic::Ordering::SeqCst);
    let bound_port = mcp.port.load(std::sync::atomic::Ordering::SeqCst);
    let port = if running && bound_port > 0 { bound_port } else { cfg.port };
    Ok(McpStatus {
        enabled: cfg.enabled,
        running,
        port,
        username: cfg.username,
        endpoint: format!("http://127.0.0.1:{port}/mcp"),
    })
}

#[command]
fn mcp_set_config(
    config: crate::models::McpConfig,
    app: tauri::AppHandle,
    db: State<'_, Arc<Database>>,
    mcp: State<'_, McpState>,
    chat_pending: State<'_, Arc<mcp::McpChatPending>>,
) -> Result<McpStatus, String> {
    let port = if config.port == 0 { 8787 } else { config.port };
    let username = if config.username.trim().is_empty() {
        "guest".to_string()
    } else {
        config.username.trim().to_string()
    };
    let config = crate::models::McpConfig {
        enabled: config.enabled,
        port,
        username,
    };
    let was_running = mcp.running.load(std::sync::atomic::Ordering::SeqCst);
    let bound_port = mcp.port.load(std::sync::atomic::Ordering::SeqCst);
    db.set_mcp_config(config.clone())?;
    // Hot reload. The username is read from the database on every tool call,
    // so only the socket lifecycle needs a restart here: keep the server
    // running untouched when the port is unchanged (rebinding the same port
    // races with the old listener releasing it), and only start/stop on an
    // actual enable/disable or port change.
    if config.enabled {
        if !was_running || bound_port != config.port {
            mcp.start(&app, db.inner().clone(), &config, chat_pending.inner().clone());
        }
    } else if was_running {
        mcp.stop();
    }
    // After a fresh start, give the bind a moment to settle so the returned
    // status reflects reality instead of the previous incarnation's flags.
    let started_now = config.enabled && (!was_running || bound_port != config.port);
    let running = if started_now {
        let deadline = std::time::Instant::now() + std::time::Duration::from_millis(1500);
        loop {
            let running = mcp.running.load(std::sync::atomic::Ordering::SeqCst);
            if running || std::time::Instant::now() >= deadline {
                break running;
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
    } else {
        mcp.running.load(std::sync::atomic::Ordering::SeqCst)
    };
    let bound_port = mcp.port.load(std::sync::atomic::Ordering::SeqCst);
    Ok(McpStatus {
        enabled: config.enabled,
        running,
        port: if running && bound_port > 0 { bound_port } else { config.port },
        username: config.username,
        endpoint: format!("http://127.0.0.1:{}/mcp", config.port),
    })
}

/// Webview side of the MCP character-chat bridge: resolves one pending
/// request created by the MCP server's `chat_with_character` tool.
#[command]
fn mcp_chat_reply(
    request_id: String,
    ok: bool,
    reply: String,
    pending: State<'_, Arc<mcp::McpChatPending>>,
) -> Result<(), String> {
    let mut map = pending.waiting.lock().map_err(|e| e.to_string())?;
    match map.remove(&request_id) {
        Some(tx) => {
            let payload = if ok { Ok(reply) } else { Err(reply) };
            let _ = tx.send(payload);
            Ok(())
        }
        None => Err("unknown or expired chat request id".to_string()),
    }
}

#[command]
async fn sync_with_peer(peer_ip: String, peer_port: u16, username: String, include_config: bool, db: State<'_, Arc<Database>>) -> Result<crate::database::MergeSummary, String> {
    let token = db.get_sync_token();
    if token.is_empty() {
        return Err("sync_token_not_set".to_string());
    }
    let mut url = format!("http://{}:{}/sync/data?user={}", peer_ip, peer_port, urlencoding::encode(&username));
    if include_config {
        url.push_str("&include=config");
    }
    // LAN peers must be reached directly: the system proxy (if any) has no
    // route to them and turns every sync into a connection error.
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(std::time::Duration::from_secs(30))
        .build()
        .map_err(|e| e.to_string())?;

    let resp = client.get(&url)
        .header("Authorization", format!("Bearer {}", token))
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !resp.status().is_success() {
        if resp.status() == reqwest::StatusCode::UNAUTHORIZED {
            return Err(format!("sync_auth_failed: {}", resp.status()));
        }
        return Err(format!("sync_peer_error: {}", resp.status()));
    }
    let body: serde_json::Value = resp.json().await.map_err(|e| e.to_string())?;
    let items: Vec<MediaItem> = serde_json::from_value(body.get("items").cloned().unwrap_or(serde_json::Value::Null))
        .map_err(|e| e.to_string())?;
    // Snapshot the local artwork vintage before the item merge: the cache
    // files on disk correspond to the pre-merge item state, and the merge may
    // replace the items (and their posterLocalAt) with the peer's versions.
    let peer_ats: std::collections::HashMap<String, u64> = items.iter().filter_map(|i| {
        i.poster_local_at.map(|at| (i.id.clone(), at))
    }).collect();
    let incoming_ids: Vec<String> = items.iter().map(|i| i.id.clone()).collect();
    let local_ats: std::collections::HashMap<String, u64> = db
        .get_items_poster_local_at(&username, &incoming_ids)
        .into_iter()
        .collect();
    let summary = db.merge_user_items(&username, items)?;

    // Poster files travel with the metadata so the receiving device renders
    // them offline and survives URL decay. A peer that predates poster sync
    // simply omits the map. Files are replaced only when the peer demonstrably
    // cached the artwork later (or nothing local exists): rendering prefers
    // the local file over the remote URL, so a blindly overwritten stale file
    // would keep masking a newer posterUrl.
    if let Some(posters) = body.get("posters").and_then(|v| v.as_object()) {
        let mut saved = 0usize;
        for (id, uri) in posters {
            if let Some(data_uri) = uri.as_str() {
                let has_local = db.poster_file_exists(id);
                let peer_at = peer_ats.get(id).copied();
                if crate::database::should_overwrite_poster(local_ats.get(id).copied(), peer_at, has_local)
                    && db.save_poster_data(id, data_uri).is_ok()
                {
                    saved += 1;
                    if let Some(at) = peer_at {
                        // Bookkeeping only — a failed timestamp write must not
                        // fail the sync after the items already merged.
                        let _ = db.set_poster_local_at_if_newer(&username, id, at);
                    }
                }
            }
        }
        if saved > 0 {
            eprintln!("sync: stored {saved} poster files from peer");
        }
    }

    // Optional encrypted profile (characters, chats, app config). The peer
    // sends it only when asked and only in the agreed pairing-code encoding;
    // decrypt fully before applying anything so a failure leaves local data
    // untouched. Old peers simply omit the field.
    if include_config {
        if let Some(encoded) = body.get("profile").and_then(|v| v.as_str()) {
            let key = crate::crypto::derive_key(&token);
            let profile = crate::crypto::decrypt_profile(&key, encoded)
                .map_err(|_| "sync_config_decrypt_failed: peer profile could not be decrypted (pairing code mismatch?)".to_string())?;
            let characters: Vec<DistilledCharacter> = serde_json::from_value(
                profile.get("characters").cloned().unwrap_or(serde_json::Value::Null),
            ).map_err(|e| format!("sync profile invalid characters: {e}"))?;
            let sessions: Vec<ChatSession> = serde_json::from_value(
                profile.get("chatSessions").cloned().unwrap_or(serde_json::Value::Null),
            ).map_err(|e| format!("sync profile invalid chat sessions: {e}"))?;
            let ai_config: Option<AIConfig> = serde_json::from_value(
                profile.get("aiConfig").cloned().unwrap_or(serde_json::Value::Null),
            ).map_err(|e| format!("sync profile invalid ai config: {e}"))?;
            let theme_config: Option<ThemeConfig> = serde_json::from_value(
                profile.get("themeConfig").cloned().unwrap_or(serde_json::Value::Null),
            ).map_err(|e| format!("sync profile invalid theme config: {e}"))?;
            db.merge_characters_for_user(&username, characters)?;
            db.merge_chat_sessions_for_user(&username, sessions)?;
            // The peer's settings win so a fresh device ends up fully
            // configured; nothing to apply when the peer has no config yet.
            if ai_config.is_some() || theme_config.is_some() {
                db.save_configs(ai_config, theme_config)?;
            }
        }
    }
    Ok(summary)
}

#[command]
fn get_sync_token(db: State<'_, Arc<Database>>) -> Result<String, String> {
    Ok(db.get_sync_token())
}

#[command]
fn set_sync_token(token: String, db: State<'_, Arc<Database>>) -> Result<(), String> {
    let trimmed = token.trim().to_string();
    if trimmed.len() < 4 {
        return Err("sync_token_too_short".to_string());
    }
    db.set_sync_token(trimmed)
}

// Password hashing (Argon2)
use argon2::{Argon2, PasswordHasher};
use argon2::password_hash::{PasswordHash, PasswordVerifier, SaltString};
use rand_core::OsRng;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // rustls 0.23 panics if a client is built before a crypto provider is
    // installed; tauri-plugin-updater's reqwest hits this on Android.
    rustls::crypto::ring::default_provider()
        .install_default()
        .expect("failed to install rustls crypto provider");

    tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .setup(|app| {
            let db = Arc::new(Database::new(app.handle()));
            app.manage(db.clone());
            
            let sync_service = sync::SyncService::new();
            app.manage(sync_service);

            // 1. Proxy Client (System Proxy Enabled) - For Google, Serper, etc.
            let proxy_client = Client::builder()
                .tcp_nodelay(true)
                .user_agent("MediaTrove/1.0")
                .local_address(std::net::IpAddr::V4(std::net::Ipv4Addr::new(0, 0, 0, 0)))
                .connect_timeout(std::time::Duration::from_secs(AI_CONNECT_TIMEOUT_SECS))
                .read_timeout(std::time::Duration::from_secs(AI_READ_TIMEOUT_SECS))
                .timeout(std::time::Duration::from_secs(AI_TOTAL_TIMEOUT_SECS))
                .build()
                .unwrap_or_else(|_| Client::new());

            // 2. Direct Client (NO PROXY) - For Moonshot, Aliyun, Domestic Services
            let direct_client = Client::builder()
                .tcp_nodelay(true)
                .user_agent("MediaTrove/1.0")
                .local_address(std::net::IpAddr::V4(std::net::Ipv4Addr::new(0, 0, 0, 0)))
                .no_proxy() // <--- CRITICAL: Bypass system proxy
                .connect_timeout(std::time::Duration::from_secs(AI_CONNECT_TIMEOUT_SECS))
                .read_timeout(std::time::Duration::from_secs(AI_READ_TIMEOUT_SECS))
                .timeout(std::time::Duration::from_secs(AI_TOTAL_TIMEOUT_SECS))
                .build()
                .unwrap_or_else(|_| Client::new());
            
            app.manage(AppState {
                proxy_client,
                direct_client,
                search_cache: RwLock::new(HashMap::new()),
                route_clients: RwLock::new(HashMap::new()),
                ddg_html: Mutex::new(DdgHtmlCircuit::default()),
            });

            // Local MCP server for external AI agents; auto-starts when the
            // user enabled it in settings (persisted in collection.json).
            let mcp_state = McpState::default();
            let chat_pending = Arc::new(mcp::McpChatPending::default());
            app.manage(chat_pending.clone());
            if let Some(cfg) = db.get_mcp_config() {
                if cfg.enabled {
                    mcp_state.start(app.handle(), db.clone(), &cfg, chat_pending);
                }
            }
            app.manage(mcp_state);

            #[cfg(debug_assertions)]
            if let Some(w) = app.get_webview_window("main") {
                w.open_devtools();
            }

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            web_search, 
            clear_search_cache, 
            bangumi_search,
            bangumi_details,
            ai_chat,
            ai_chat_stream,
            ai_upload_file,
            ai_asr,
            ai_tts,
            wiki_pageimages,
            douban_cover,
            bilibili_cover,
            bing_image_search,
            fetch_og_image,
            test_proxy,
            test_search_provider,
            test_omdb,
            save_ai_config,
            append_io_log,
            save_theme_config,
            get_app_configs,
            get_collection,
            save_item,
            remove_item,
            import_collection,
            reorder_collection,
            export_collection,
            get_characters,
            save_character,
            remove_character,
            get_chat_sessions,
            save_chat_session,
            remove_chat_session,
            register_user,
            login_user,
            reset_user_password,
            migrate_guest_data,
            cache_poster,
            remove_poster,
            get_poster_base64,
            save_poster_data,
            get_sync_token,
            set_sync_token,
            start_sync_server,
            get_peers,
            sync_with_peer,
            create_pair_ticket,
            pair_with_peer,
            mcp_get_status,
            mcp_set_config,
            mcp_chat_reply
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
