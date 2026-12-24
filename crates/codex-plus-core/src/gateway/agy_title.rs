//! Antigravity 2.40.0 新会话标题。只匹配在独立回环实例中核对过的模板。
//! 系统指令只存 SHA-256。不要用用户消息关键词、请求先后或大小猜用途。
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

const TITLE_SYSTEM_SHA256: &str =
    "4baad3a0936f648b3e4dd93a6b237c1bcd0e28975adaddc5e0866a52d2273f10";

fn single_text(message: &Value) -> Option<&str> {
    if message.as_object()?.len() != 2 || message.get("role")? != "user" {
        return None;
    }
    let [part] = message.get("parts")?.as_array()?.as_slice() else {
        return None;
    };
    if part.as_object()?.len() != 1 {
        return None;
    }
    part.get("text")?.as_str()
}

fn title_input<'a>(request: &'a Value, fingerprint: &str) -> Option<&'a str> {
    // 白名单排除工具、附件、缓存、多轮和未知扩展。模板升级时保持正常转发。
    if request.as_object()?.len() != 4 || request.pointer("/labels/client")? != "antigravity-hub" {
        return None;
    }
    // 2.40.0 的 Neon Medium 和混合模型组分别使用以下完整配置，不能交叉匹配。
    let config = request.get("generationConfig")?;
    if config != &json!({"thinkingConfig":{"includeThoughts":true,"thinkingBudget":4096}})
        && config != &json!({"thinkingConfig":{"includeThoughts":false,"thinkingBudget":0}})
    {
        return None;
    }
    let [message] = request.get("contents")?.as_array()?.as_slice() else {
        return None;
    };
    let text = single_text(message)?.trim();
    let system = single_text(request.get("systemInstruction")?)?;
    if text.is_empty() || format!("{:x}", Sha256::digest(system.as_bytes())) != fingerprint {
        return None;
    }
    Some(text)
}

fn summarize(input: &str) -> String {
    // 设备上的标题可能出现在侧栏。跳过代码块、网址和疑似凭据，避免直接展示。
    let line = input.trim().lines().next().unwrap_or_default();
    let lower = line.to_ascii_lowercase();
    if [
        "sk-", "aiza", "ya29.", "1//", "ghp_", "github_pat_", "cpx-gw-",
        "://", "api_key", "api key", "apikey", "password", "bearer ", "密码", "密钥", "~~~", "\x60\x60\x60"
    ]
        .iter()
        .any(|marker| lower.contains(*marker))
    {
        return "新会话".to_owned();
    }
    let mut subject = line.trim_matches(|c: char| c.is_whitespace() || "，,。！？?!#".contains(c));
    for prefix in ["麻烦你", "麻烦", "能不能", "能否", "可以帮我", "请你", "请帮我", "你帮我", "帮我", "我想", "给我"] {
        if let Some(rest) = subject.strip_prefix(prefix)
            && !rest.trim().is_empty()
        {
            subject = rest.trim_start();
        }
    }
    let mut result = subject.split_whitespace().collect::<Vec<_>>().join(" ");
    for verb in ["分析", "对比", "比较", "更新", "排查", "检查", "修复", "优化", "解释", "整理", "看看"] {
        if let Some(rest) = result.strip_prefix(verb) {
            let rest = rest.trim_start();
            let target = rest.strip_prefix("一下").unwrap_or(rest).trim();
            if !target.is_empty() {
                result = match verb {
                    "分析" | "对比" | "比较" => format!("{target}{verb}"),
                    "看看" if target.contains("代码") && target.contains("报错") => "代码报错排查".into(),
                    "看看" => target.to_owned(),
                    _ if target.starts_with(|c: char| c.is_ascii_alphanumeric()) => format!("{verb} {target}"),
                    _ => format!("{verb}{target}"),
                };
            }
            break;
        }
    }
    let title: String = result.chars().filter(|c| !c.is_control()).take(24).collect();
    if title.trim().is_empty() {
        "新会话".to_owned()
    } else {
        title.trim_end().to_owned()
    }
}

pub(super) fn local_response_value(request: &Value, raw_len: usize) -> Option<Value> {
    if raw_len > 32 * 1024 {
        return None;
    }
    let title = summarize(title_input(request, TITLE_SYSTEM_SHA256)?);
    Some(json!({
        "candidates": [{
            "index": 0,
            "content": {"role":"model","parts":[{"text":title}]},
            "finishReason":"STOP"
        }]
    }))
}

#[cfg_attr(not(test), allow(dead_code))]
pub(super) fn local_response(body: &[u8]) -> Option<Value> {
    // 避免对大型正文和图片请求重复反序列化。超限时回到原转发流程。
    if body.len() > 32 * 1024 {
        return None;
    }
    let request: Value = serde_json::from_slice(body).ok()?;
    local_response_value(&request, body.len())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request() -> Value {
        json!({
            "labels":{"client":"antigravity-hub"},
            "contents":[{"role":"user","parts":[{"text":"请帮我生成会话标题"}]}],
            "systemInstruction":{"role":"user","parts":[{"text":"synthetic test template"}]},
            "generationConfig":{"thinkingConfig":{"includeThoughts":true,"thinkingBudget":4096}}
        })
    }

    #[test]
    fn agy_title_requires_verified_system_and_single_plain_turn() {
        let hash = format!("{:x}", Sha256::digest(b"synthetic test template"));
        let base = request();
        assert_eq!(title_input(&base, &hash), Some("请帮我生成会话标题"));
        assert!(local_response(&serde_json::to_vec(&base).unwrap()).is_none());
        for (path, value) in [
            ("/labels/client", json!("other")),
            ("/contents/0/role", json!("model")),
            ("/contents/0/parts/0/text", json!("  ")),
            ("/systemInstruction/parts/0/text", json!("write a conversation title")),
            ("/generationConfig/thinkingConfig/thinkingBudget", json!(0)),
            ("/contents/0/parts", json!([{"text":"x"},{"text":"y"}])),
            ("/contents/0/parts", json!([{"text":"x","inlineData":{}}])),
            ("/contents", json!([base["contents"][0],base["contents"][0]])),
        ] {
            let mut v = base.clone();
            *v.pointer_mut(path).unwrap() = value;
            assert!(title_input(&v, &hash).is_none(), "{path}");
        }
        for key in ["tools", "toolConfig", "cachedContent", "unknown"] {
            let mut v = base.clone();
            v[key] = json!([]);
            assert!(title_input(&v, &hash).is_none(), "{key}");
        }
        assert!(local_response(b"bad json").is_none());
    }

    #[test]
    fn agy_mixed_group_title_requires_exact_non_thinking_config() {
        let hash = format!("{:x}", Sha256::digest(b"synthetic test template"));
        let mut v = request();
        v["generationConfig"] = json!({"thinkingConfig":{"includeThoughts":false,"thinkingBudget":0}});
        assert_eq!(title_input(&v, &hash), Some("请帮我生成会话标题"));
        for config in [
            json!({"includeThoughts":false,"thinkingBudget":4096}),
            json!({"includeThoughts":true,"thinkingBudget":0}),
            json!({"includeThoughts":false,"thinkingBudget":0,"extra":true}),
            json!({"thinkingBudget":0}),
        ] {
            v["generationConfig"]["thinkingConfig"] = config;
            assert!(title_input(&v, &hash).is_none());
        }
    }

    #[test]
    fn agy_local_title_is_opt_in() {
        use crate::gateway::store::GatewaySettings;
        let mut gateway: GatewaySettings = serde_json::from_value(json!({"version":6})).unwrap();
        assert!(!gateway.agy_local_title);
        gateway.agy_local_title = true;
        let saved = serde_json::to_value(&gateway).unwrap();
        assert_eq!(saved["agyLocalTitle"], true);
        assert!(serde_json::from_value::<GatewaySettings>(saved).unwrap().agy_local_title);
    }

    #[test]
    fn agy_title_rules_and_limits() {
        for (text, title) in [
            ("帮我分析一下 PMUT 的谐振频率", "PMUT 的谐振频率分析"),
            ("你帮我看看这个代码为什么报错", "代码报错排查"),
            ("帮我更新一下 Codex++", "更新 Codex++"),
            ("我想对比一下 PZT 和 AlN 的性能", "PZT 和 AlN 的性能对比"),
            ("  Hello   world!\n下一行", "Hello world"),
            ("这是密钥", "新会话"),
        ] {
            assert_eq!(summarize(text), title);
        }
        assert_eq!(summarize(&"声".repeat(30)).chars().count(), 24);
    }
}
