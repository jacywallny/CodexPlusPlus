//! Gemini API。请求沿用网关的 Responses → Chat 和已有的 Gemini 内容转换，
//! 只发送公开 API 请求体，不带订阅的 OAuth、项目或 Code Assist 信封。
//! 响应在传输边界转为 Chat，使流式工具、用量、压缩和非流式回复共用现有管线。
use anyhow::{Context, ensure};
use serde_json::{Value, json};

use crate::gateway::subscriptions::{chat, code_assist};

/// Gemini API Key 请求头。
pub const GEMINI_API_KEY_HEADER: &str = "x-goog-api-key";

/// 整理 Gemini 基础路径：
/// - 末尾带 `#` 时原样使用（去掉 `#`）；
/// - 剥掉误粘上的 `/models/...:generateContent` 等具体方法路径；
/// - 仅有域名（无路径）时补 `/v1beta`；带 `/v1` 或 `/v1beta` 等版本路径则保留。
pub fn normalize_gemini_base_url(base_url: &str) -> String {
    let trimmed = base_url.trim();
    if let Some(exact) = trimmed.strip_suffix('#') {
        return exact.trim_end_matches('/').to_string();
    }
    let mut base = trimmed.trim_end_matches('/').to_string();
    if let Some(idx) = base.find("/models/") {
        base.truncate(idx);
    } else if let Some(stripped) = base.strip_suffix("/models") {
        base = stripped.to_string();
    }
    let base = base.trim_end_matches('/');
    if base.is_empty() {
        return String::new();
    }
    let origin_only = base
        .split_once("://")
        .map_or(!base.contains('/'), |(_, rest)| !rest.contains('/'));
    if origin_only {
        format!("{base}/v1beta")
    } else {
        base.to_string()
    }
}

fn models_base_url(base: &str) -> String {
    let trimmed = base.trim();
    if let Some(exact) = trimmed.strip_suffix('#') {
        return format!("{}/models", exact.trim_end_matches('/'));
    }
    let base = trimmed.trim_end_matches('/');
    if base.ends_with("/v1beta") || base.ends_with("/v1") {
        format!("{base}/models")
    } else {
        format!("{base}/v1beta/models")
    }
}

pub(crate) fn models_url(base: &str) -> String {
    format!("{}?pageSize=1000", models_base_url(base))
}

pub(crate) fn endpoint(base: &str, model: &str, stream: bool) -> anyhow::Result<String> {
    let model = model.strip_prefix("models/").unwrap_or(model);
    ensure!(!model.is_empty() && model != "." && model != ".."
        && model.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b)),
        "Gemini 模型 ID 无效，请填上游模型名");
    let raw_for_parse = base.trim().strip_suffix('#').unwrap_or(base.trim());
    let url = reqwest::Url::parse(raw_for_parse).context("Gemini 地址无效")?;
    ensure!(matches!(url.scheme(), "http" | "https") && url.username().is_empty()
        && url.password().is_none() && url.query().is_none() && url.fragment().is_none(),
        "请填 Gemini 根地址或 /v1beta 地址，不含密钥和查询参数");
    let method = if stream { "streamGenerateContent?alt=sse" } else { "generateContent" };
    Ok(format!("{}/{model}:{method}", models_base_url(base)))
}

/// 后台仅为启用了 AGY 档位的供应商补后缀。其他 Gemini 站点的裸名原样发送。
pub(crate) fn family(id: &str) -> Option<(&'static str, &'static [&'static str], u64, u64)> {
    const LEVELS: &[&str] = &["low", "medium", "high", "xhigh"];
    Some(match id {
        "gemini-4-neon" => ("Neon", LEVELS, 524288, 65536),
        "gemini-4-carbon" => ("Carbon", &LEVELS[..3], 1048576, 32768),
        "gemini-4-hydrogen" => ("Hydrogen", LEVELS, 1048576, 65536),
        "gemini-4-helium" => ("Helium", LEVELS, 1048576, 65536),
        _ => return None,
    })
}

fn populate(fields: &mut Value, model: &str, default: &str) -> anyhow::Result<()> {
    let (name, levels, _, _) = family(model).context("无效的 AGY 模型")?;
    ensure!(levels.contains(&default), "{model} 不支持 {default} 思考档位");
    fields["codex_plus_agy"] = json!(true);
    fields["display_name"] = json!(format!("Gemini 4 {name}"));
    fields["default_reasoning_level"] = json!(default);
    fields["supported_reasoning_levels"] = json!(levels.iter().map(|level| {
        json!({"effort":level, "description":level})
    }).collect::<Vec<_>>());
    Ok(())
}

use crate::settings::{RelayProfile, RelayProtocol};

pub(crate) fn configure(
    relay: &mut RelayProfile,
    efforts: &std::collections::BTreeMap<String, String>,
) -> anyhow::Result<()> {
    if relay.protocol != RelayProtocol::GeminiNative || efforts.is_empty() {
        return Ok(());
    }
    let mut map = crate::relay_config::parse_model_metadata_map(&relay.model_metadata)?;
    for (model, effort) in efforts {
        populate(map.entry(model.clone()).or_insert_with(|| json!({})), model, effort)?;
    }
    relay.model_metadata = serde_json::to_string(&map)?;
    Ok(())
}

pub(crate) fn default_effort(relay: &RelayProfile, model: &str) -> Option<String> {
    let (_, levels, _, _) = family(model)?;
    if relay.protocol != RelayProtocol::GeminiNative { return None; }
    let map = crate::relay_config::parse_model_metadata_map(&relay.model_metadata).ok()?;
    let fields = map.get(model)?;
    if fields["codex_plus_agy"] != true { return None; }
    Some(fields["default_reasoning_level"].as_str()
        .filter(|level| levels.contains(level)).unwrap_or("medium").to_owned())
}

/// 仅在上游边界解析档位，目录、会话和组内路由始终用同一个系列名。
pub(crate) fn wire_model(relay: &RelayProfile, model: &str, effort: Option<&str>) -> String {
    let Some(default) = default_effort(relay, model) else { return model.to_owned() };
    let level = match effort.unwrap_or("").trim().to_ascii_lowercase().as_str() {
        "minimal" | "low" => "low",
        "medium" => "medium",
        "high" => "high",
        "extra" | "extra_high" | "xhigh" | "max" | "persistent" | "ultra" => {
            if model == "gemini-4-carbon" { "high" } else { "xhigh" }
        }
        _ => default.as_str(),
    };
    format!("{model}-{level}")
}

pub(crate) fn collapse_preset(relay: &mut RelayProfile) -> anyhow::Result<()> {
    if relay.protocol != RelayProtocol::GeminiNative { return Ok(()); }
    let models = crate::gateway::route::relay_models(relay);
    let mut list = Vec::new();
    let mut defaults = std::collections::BTreeMap::new();
    for model in &models {
        let mut slug = model.as_str();
        let mut level = "medium";
        if tier(slug).is_some() && let Some((base, suffix)) = slug.rsplit_once('-') {
            slug = base;
            level = suffix;
        }
        if family(slug).is_some() && default_effort(relay, slug).is_none() {
            defaults.entry(slug.to_owned()).or_insert_with(|| level.to_string());
        }
        if !list.contains(&slug) { list.push(slug); }
    }
    if list.iter().copied().ne(models.iter().map(String::as_str)) {
        relay.model_list = list.join("\n");
        if let Some(first) = list.first() {
            crate::relay_config::set_relay_profile_model(relay, first)?;
        }
    }
    configure(relay, &defaults)
}

/// 已分档的 AGY ID 本身决定强度，不能被客户端通用的 reasoning.effort 覆盖。
pub(crate) fn tier(model: &str) -> Option<(&'static str, &'static str, u64, u64)> {
    let (family, level) = model.rsplit_once('-')?;
    let (name, _, window, limit) = self::family(family)?;
    let level = match level {
        "low" => "LOW",
        "medium" => "MEDIUM",
        "high" => "HIGH",
        "xhigh" if name != "Carbon" => "XHIGH",
        _ => return None,
    };
    Some((name, level, window, limit))
}

/// 同步直连和网关目录。档位是模型 ID 的一部分，通用模板的其他档位不能生效。
pub(crate) fn apply_catalog_tiers(
    entries: &mut [crate::model_suffix::ModelCatalogEntry],
    metadata: &mut serde_json::Map<String, Value>,
) {
    for entry in entries {
        if let Some((_, _, window, _)) = family(&entry.slug)
            && metadata.get(&entry.slug).is_some_and(|m| m["codex_plus_agy"] == true)
        {
            entry.suffix_window.get_or_insert(window);
            continue;
        }
        let Some((_, level, window, _)) = tier(&entry.slug) else {
            continue;
        };
        entry.suffix_window.get_or_insert(window);
        let fields = metadata.entry(entry.slug.to_ascii_lowercase()).or_insert_with(|| json!({}));
        let effort = level.to_ascii_lowercase();
        fields["default_reasoning_level"] = json!(effort);
        fields["supported_reasoning_levels"] = json!([{
            "effort": effort, "description": entry.slug
        }]);
    }
}

pub(crate) fn request(chat: &Value, model: &str) -> Value {
    let mut body = code_assist::build_request(chat, code_assist::Flavor::GeminiCli, model);
    if let Some((_, level, _, limit)) = tier(model) {
        let gen_config = &mut body["generationConfig"];
        gen_config["thinkingConfig"] = json!({"includeThoughts": true, "thinkingLevel": level});
        let max = gen_config["maxOutputTokens"].as_u64().unwrap_or(limit);
        gen_config["maxOutputTokens"] = json!(max.min(limit));
    }
    body
}

fn decode(decoder: &mut code_assist::Decoder, data: &str) -> anyhow::Result<Vec<u8>> {
    if data.trim().is_empty() || data.trim() == "[DONE]" {
        return Ok(Vec::new());
    }
    serde_json::from_str::<serde_json::Value>(data).context("Gemini 返回无效 JSON")?;
    let bytes = decoder.feed(data);
    if let Some((code, message)) = decoder.take_early_error() {
        anyhow::bail!("Gemini {code}: {message}");
    }
    Ok(bytes)
}

fn finish(decoder: &mut code_assist::Decoder) -> anyhow::Result<Vec<u8>> {
    ensure!(decoder.has_finish_reason(), "Gemini 流在结束标记之前中断");
    Ok(decoder.end())
}

pub(crate) async fn normalize(
    mut response: reqwest::Response,
    model: &str,
    stream: bool,
) -> anyhow::Result<reqwest::Response> {
    if !response.status().is_success() {
        return Ok(response);
    }
    let mut headers = response.headers().clone();
    headers.remove(reqwest::header::CONTENT_LENGTH);
    headers.remove(reqwest::header::CONTENT_ENCODING);
    let mut decoder = code_assist::Decoder::new(model);
    let sse = headers.get(reqwest::header::CONTENT_TYPE)
        .and_then(|h| h.to_str().ok()).is_some_and(|s| s.starts_with("text/event-stream"));
    let body = if sse {
        let state = (response, chat::SseReader::default(), decoder);
        let chunks = futures_util::stream::try_unfold(state, |(mut res, mut reader, mut dec)| async move {
            while !dec.is_finished() {
                let mut out = Vec::new();
                if let Some(chunk) = res.chunk().await? {
                    for (_, data) in reader.push(&chunk)? {
                        out.extend(decode(&mut dec, &data)?);
                    }
                } else {
                    if let Some((_, data)) = reader.finish()? {
                        out.extend(decode(&mut dec, &data)?);
                    }
                    out.extend(finish(&mut dec)?);
                }
                if !out.is_empty() {
                    return Ok::<_, anyhow::Error>(Some((out, (res, reader, dec))));
                }
            }
            Ok(None)
        });
        reqwest::Body::wrap_stream(chunks)
    } else {
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await? {
            ensure!(bytes.len() + chunk.len() <= 32 * 1024 * 1024, "Gemini 响应过大");
            bytes.extend_from_slice(&chunk);
        }
        let mut output = decode(&mut decoder, std::str::from_utf8(&bytes)?)?;
        output.extend(finish(&mut decoder)?);
        if !stream {
            output = serde_json::to_vec(&chat::aggregate(std::str::from_utf8(&output)?, model)?)?;
        }
        reqwest::Body::from(output)
    };
    let mut normalized = http::Response::new(body);
    headers.insert(reqwest::header::CONTENT_TYPE, http::HeaderValue::from_static(
        if sse || stream { "text/event-stream" } else { "application/json" }
    ));
    *normalized.headers_mut() = headers;
    Ok(normalized.into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn agy_legacy_catalog_and_wire_efforts() {
        let mut relay = crate::provider_import::pool_relay_profile(
            "test", "https://relay.invalid/antigravity", "fixture", RelayProtocol::GeminiNative,
            "gemini-4-neon-high", "gemini-4-neon-high\ngemini-4-neon-medium\ngemini-4-carbon-medium\ngemini-4-hydrogen-medium", &[],
        ).unwrap();
        let neon = "gemini-4-neon";
        assert_eq!(wire_model(&relay, neon, Some("high")), neon);
        collapse_preset(&mut relay).unwrap();
        let snapshot = relay.clone();
        collapse_preset(&mut relay).unwrap();
        assert_eq!(relay, snapshot);
        assert_eq!(crate::gateway::route::relay_models(&relay).len(), 3);
        assert_eq!(crate::relay_config::relay_profile_model(&relay), neon);
        assert_eq!(wire_model(&relay, neon, None), "gemini-4-neon-high");
        let catalog = crate::aggregate_catalog::build_member_catalog(&relay).unwrap();
        let entries = catalog["models"].as_array().unwrap();
        assert_eq!(entries.len(), 3);
        let mut count = 0;
        for entry in entries {
            let slug = entry["slug"].as_str().unwrap();
            for level in entry["supported_reasoning_levels"].as_array().unwrap() {
                let effort = level["effort"].as_str().unwrap();
                let full = wire_model(&relay, slug, Some(effort));
                assert_eq!(full, format!("{slug}-{effort}"));
                assert!(tier(&full).is_some());
                count += 1;
            }
        }
        assert_eq!(count, 11);
        assert_eq!(wire_model(&relay, "gemini-4-carbon", Some("xhigh")), "gemini-4-carbon-high");
        assert_eq!(wire_model(&relay, "gemini-4-neon-low", Some("high")), "gemini-4-neon-low");
    }

    #[test]
    fn gemini_native_tiers_images_and_keys() {
        let mut count = 0;
        for family in ["neon", "carbon", "hydrogen"] {
            for level in ["low", "medium", "high", "xhigh"] {
                let model = format!("gemini-4-{family}-{level}");
                if family == "carbon" && level == "xhigh" {
                    assert!(tier(&model).is_none());
                    continue;
                }
                count += 1;
                let body = request(&json!({
                    "reasoning_effort":"low",
                    "messages":[{"role":"user","content":[{"type":"image_url",
                        "image_url":{"url":"data:image/png;base64,YWJj"}}]}]
                }), &model);
                assert_eq!(body["generationConfig"]["thinkingConfig"]["thinkingLevel"], level.to_uppercase());
                assert_eq!(body["generationConfig"]["maxOutputTokens"], if family == "carbon" {32768} else {65536});
                assert!(body.to_string().contains("YWJj"));
                assert!(body.get("model").is_none());
                assert!(body.get("project").is_none());
            }
        }
        assert_eq!(count, 11);
        let base = "https://relay.test/antigravity";
        let model = "gemini-4-neon-medium";
        let url = endpoint(base, model, true).unwrap();
        assert_eq!(url, format!("{base}/v1beta/models/{model}:streamGenerateContent?alt=sse"));
        assert_eq!(url, endpoint(&format!("{base}/v1beta/"), model, true).unwrap());
        assert!(endpoint(base, "../x?key=x", false).is_err());
        let relay = crate::provider_import::pool_relay_profile(
            "test", base, "test-only", RelayProtocol::GeminiNative, model, model, &[],
        ).unwrap();
        assert!(relay.requires_protocol_proxy_conversion());
        let catalog = crate::aggregate_catalog::build_member_catalog(&relay).unwrap();
        let entry = &catalog["models"][0];
        assert_eq!(entry["context_window"], 524288);
        assert_eq!(entry["default_reasoning_level"], "medium");
        let levels: Vec<&str> = entry["supported_reasoning_levels"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|item| item["effort"].as_str())
            .collect();
        assert_eq!(levels, vec!["low", "medium", "high", "xhigh"]);
        assert_eq!(serde_json::to_value(relay.protocol).unwrap(), "geminiNative");
        let req = crate::relay_headers::apply_for_protocol(reqwest::Client::new().post(url), &relay)
            .build().unwrap();
        assert_eq!(req.headers()["x-goog-api-key"], "test-only");
        assert!(!req.headers().contains_key("authorization"));
    }

    #[tokio::test]
    async fn gemini_native_sse_accepts_final_event_without_newline_and_rejects_oversized_line() {
        let model = "gemini-4-neon-xhigh";
        let response = |data: String| -> reqwest::Response {
            http::Response::builder().header("content-type", "text/event-stream")
                .body(reqwest::Body::from(data)).unwrap().into()
        };
        let event = json!({"candidates":[{"content":{"parts":[{"text":"OK"}]},"finishReason":"STOP"}]});
        let sse = normalize(response(format!("data: {event}")), model, true)
            .await.unwrap().text().await.unwrap();
        assert!(sse.contains("OK"));

        // 同一个合法事件仅增加 JSON 前的空白，确认超限在 SSE 层终止，不作为正常回复交付。
        let oversized = format!("data: {}{event}\n\n", " ".repeat(4 * 1024 * 1024));
        let res = normalize(response(oversized), model, true).await.unwrap();
        assert!(res.bytes().await.is_err());
    }

    #[tokio::test]
    async fn gemini_native_sse_and_json() {
        let model = "gemini-4-neon-xhigh";
        let event = json!({"candidates":[{"content":{"parts":[{"text":"OK"}]},"finishReason":"STOP"}],
            "usageMetadata":{"promptTokenCount":3,"candidatesTokenCount":1,"thoughtsTokenCount":5}});
        let response = |mime: &str, text: String| -> reqwest::Response {
            http::Response::builder().header("content-type", mime)
                .body(reqwest::Body::from(text)).unwrap().into()
        };
        let json = normalize(response("application/json", event.to_string()), model, false)
            .await.unwrap().json::<Value>().await.unwrap();
        assert_eq!(json["choices"][0]["message"]["content"], "OK");
        assert_eq!(json["usage"]["completion_tokens"], 6);
        let sse = normalize(response("text/event-stream", format!("data: {event}\n\n")), model, true)
            .await.unwrap().text().await.unwrap();
        let converted = crate::protocol_proxy::chat_sse_to_responses_sse(&sse);
        assert!(converted.contains("response.completed"));
        assert!(converted.contains("OK"));
        let broken = normalize(response("text/event-stream", "data: {}\n\n".into()), model, true)
            .await.unwrap();
        assert!(broken.bytes().await.is_err());
    }

    #[test]
    fn gemini_native_tool_signature_round_trip() {
        let model = "gemini-4-hydrogen-medium";
        let mut decoder = code_assist::Decoder::new(model);
        let mut sse = decode(&mut decoder, &json!({
            "responseId":"native-fixture",
            "candidates":[{"content":{"parts":[{"thoughtSignature":"fixture-signature",
              "functionCall":{"name":"lookup","args":{"n":2}}}]},"finishReason":"STOP"}]
        }).to_string()).unwrap();
        sse.extend(finish(&mut decoder).unwrap());
        let reply = chat::aggregate(std::str::from_utf8(&sse).unwrap(), model).unwrap();
        let msg = &reply["choices"][0]["message"];
        let body = request(&json!({"messages":[{"role":"user","content":"lookup"},msg,
            {"role":"tool","tool_call_id":msg["tool_calls"][0]["id"],"content":"done"}]}), model);
        assert!(body.to_string().contains("fixture-signature"));
        assert!(body.to_string().contains("functionResponse"));
    }
}
