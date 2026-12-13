//! Gemini 原生 API。请求沿用网关的 Responses → Chat 和已有的 Gemini 内容转换，
//! 只发送公开 API 请求体，不带订阅的 OAuth、项目或 Code Assist 信封。
//! 响应在传输边界转为 Chat，使流式工具、用量、压缩和非流式回复共用现有管线。
use anyhow::{Context, ensure};
use serde_json::{Value, json};

use crate::gateway::subscriptions::{chat, code_assist};

pub(crate) fn models_url(base: &str) -> String {
    let base = base.trim().trim_end_matches('/');
    if base.ends_with("/v1beta") || base.ends_with("/v1") {
        format!("{base}/models")
    } else {
        format!("{base}/v1beta/models")
    }
}

pub(crate) fn endpoint(base: &str, model: &str, stream: bool) -> anyhow::Result<String> {
    let model = model.strip_prefix("models/").unwrap_or(model);
    ensure!(!model.is_empty() && model != "." && model != ".."
        && model.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b)),
        "Gemini 模型 ID 无效，请填上游模型名");
    let url = reqwest::Url::parse(base).context("Gemini 地址无效")?;
    ensure!(matches!(url.scheme(), "http" | "https") && url.username().is_empty()
        && url.password().is_none() && url.query().is_none() && url.fragment().is_none(),
        "请填 Gemini 根地址或 /v1beta 地址，不含密钥和查询参数");
    let method = if stream { "streamGenerateContent?alt=sse" } else { "generateContent" };
    Ok(format!("{}/{model}:{method}", models_url(base)))
}

/// 已分档的 AGY ID 本身决定强度，不能被客户端通用的 reasoning.effort 覆盖。
pub(crate) fn tier(model: &str) -> Option<(&'static str, &'static str, u64, u64)> {
    let (family, level) = model.rsplit_once('-')?;
    let (name, window, limit) = match family {
        "gemini-4-neon" => ("Neon", 524288, 65536),
        "gemini-4-carbon" => ("Carbon", 1048576, 32768),
        "gemini-4-hydrogen" => ("Hydrogen", 1048576, 65536),
        _ => return None,
    };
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
    ensure!(decoder.has_finish_reason() || decoder.is_finished(),
        "Gemini 流在 finishReason 之前中断");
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
                    for (_, data) in reader.push(&chunk) {
                        out.extend(decode(&mut dec, &data)?);
                    }
                } else {
                    if let Some((_, data)) = reader.finish() {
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
    use crate::settings::RelayProtocol;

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
        assert_eq!(entry["supported_reasoning_levels"].as_array().unwrap().len(), 1);
        assert_eq!(entry["supported_reasoning_levels"][0]["effort"], "medium");
        assert_eq!(serde_json::to_value(relay.protocol).unwrap(), "geminiNative");
        let req = crate::relay_headers::apply_for_protocol(reqwest::Client::new().post(url), &relay)
            .build().unwrap();
        assert_eq!(req.headers()["x-goog-api-key"], "test-only");
        assert!(!req.headers().contains_key("authorization"));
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
