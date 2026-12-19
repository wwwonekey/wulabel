//! 第三方大模型辅助标注（OpenAI 兼容接口）：通义千问、豆包、Gemini、OpenAI、本地 Ollama 等。
//!
//! 用用户自己在设置里填的地址、Key、模型名，调 POST {地址}/chat/completions：
//! 图片 + 项目类别（含识别说明、整体规则）发过去，让模型按类别返回 JSON 框，结果作为预标注（来源记为 ai）。
//! 各家模型框的写法不一样，按服务商设置里的「框的格式」换算：
//! - xyxy1000：[x1, y1, x2, y2]，按图片宽高 0–1000 归一化（千问 Qwen3-VL、豆包等）
//! - yxyx1000：[ymin, xmin, ymax, xmax]，0–1000 归一化（Gemini 的 box_2d）
//! - pixel：发过去那张图上的像素坐标（千问 Qwen2.5-VL）。这种发图前先把宽高缩成 28 的倍数，模型不会再缩放

use std::path::Path;
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::ai::{AiModel, Rules};
use crate::error::{msg, AppError, AppResult};
use crate::runtime::Runtime;
use crate::t;

/// 模型编码的前缀：oai:{服务商 id}（和巡瞳的模型编码区分开）
pub const PREFIX: &str = "oai:";

/// 设置里的一个第三方 AI 服务
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct LlmProvider {
    pub id: String,
    /// 显示名（比如「通义千问」）
    pub name: String,
    /// 预设：qwen / doubao / gemini / openai / ollama / custom（只给界面用）
    pub preset: String,
    /// 接口地址，到 /v1 这一级，比如 https://dashscope.aliyuncs.com/compatible-mode/v1
    pub url: String,
    /// API Key（本地 Ollama 可以不填），只保存在本机设置文件里
    pub key: String,
    pub model: String,
    /// 框的格式：xyxy1000（默认）/ yxyx1000 / pixel
    pub box_format: String,
}

impl LlmProvider {
    fn label(&self) -> String {
        if self.name.trim().is_empty() { self.model.trim().to_string() } else { self.name.trim().to_string() }
    }

    fn ready(&self) -> bool {
        !self.url.trim().is_empty() && !self.model.trim().is_empty()
    }
}

/// 设置里填好了的第三方 AI，作为标注页「AI 平台」里可选的识别方式
pub fn models(rt: &Runtime) -> Vec<AiModel> {
    rt.settings()
        .llm_providers
        .iter()
        .filter(|p| p.ready())
        .map(|p| AiModel {
            code: format!("{PREFIX}{}", p.id),
            name: if p.name.trim().is_empty() { p.model.trim().to_string() } else { format!("{} · {}", p.name.trim(), p.model.trim()) },
            description: t!("把图片和项目类别发给这个大模型，按类别画框。框准不准要看模型，先在一张图上试"),
            provider: "llm".into(),
        })
        .collect()
}

/// 模型编码是第三方 AI 的，返回对应的服务商设置；不是的返回 None（交给巡瞳）
pub fn provider_of(rt: &Runtime, model: &str) -> AppResult<Option<LlmProvider>> {
    let Some(id) = model.strip_prefix(PREFIX) else { return Ok(None) };
    let p = rt
        .settings()
        .llm_providers
        .into_iter()
        .find(|p| p.id == id)
        .ok_or_else(|| msg(t!("这个 AI 服务已经在设置里删掉了，请重新选择")))?;
    if !p.ready() {
        return Err(msg(t!("「{name}」还没填完：要填接口地址和模型名（设置 → 第三方 AI）", name = p.label())));
    }
    Ok(Some(p))
}

// ---------- 调接口 ----------

fn endpoint(p: &LlmProvider) -> String {
    let base = p.url.trim().trim_end_matches('/');
    if base.ends_with("/chat/completions") { base.to_string() } else { format!("{base}/chat/completions") }
}

/// 错误信息里的说明：OpenAI 是 {error:{message}}，Gemini 可能是 [{error:{message}}]
fn error_detail(body: &str) -> String {
    let v: serde_json::Value = serde_json::from_str(body).unwrap_or_default();
    let v = if v.is_array() { v[0].clone() } else { v };
    v["error"]["message"]
        .as_str()
        .or(v["error"].as_str())
        .or(v["message"].as_str())
        .or(v["msg"].as_str())
        .map(String::from)
        .unwrap_or_else(|| body.chars().take(200).collect())
}

fn err_of(p: &LlmProvider, e: ureq::Error) -> AppError {
    let name = p.label();
    match e {
        ureq::Error::Status(code, resp) => {
            let detail = error_detail(&resp.into_string().unwrap_or_default());
            match code {
                401 | 403 => msg(t!("{name} 拒绝了请求（{code}）：{detail}。请检查 API Key", name = name, code = code, detail = detail)),
                404 => msg(t!("{name} 找不到接口或模型（404）：{detail}。请检查接口地址和模型名", name = name, detail = detail)),
                402 | 429 => msg(t!("{name} 额度不足或调用太频繁：{detail}", name = name, detail = detail)),
                _ => msg(t!("{name} 返回错误（{code}）：{detail}", name = name, code = code, detail = detail)),
            }
        }
        e => msg(t!("连不上 {name}：{e}", name = name, e = e)),
    }
}

/// 发一次对话请求，返回模型回复的文字。限流（429）时退避重试；
/// 有的模型（推理类）不接受 temperature，被拒了就去掉再发一次
fn chat(p: &LlmProvider, content: serde_json::Value) -> AppResult<String> {
    let mut body = serde_json::json!({
        "model": p.model.trim(),
        "temperature": 0,
        "messages": [{ "role": "user", "content": content }],
    });
    let mut wait = 2;
    let mut attempt = 0;
    loop {
        attempt += 1;
        let mut req = ureq::post(&endpoint(p)).set("Content-Type", "application/json; charset=utf-8").timeout(Duration::from_secs(180));
        if !p.key.trim().is_empty() {
            req = req.set("Authorization", &format!("Bearer {}", p.key.trim()));
        }
        match req.send_string(&body.to_string()) {
            Ok(resp) => {
                let text = resp.into_string().map_err(|e| msg(t!("读取 {name} 的返回失败：{e}", name = p.label(), e = e)))?;
                let v: serde_json::Value =
                    serde_json::from_str(&text).map_err(|_| msg(t!("{name} 返回的不是 JSON，请检查接口地址（一般到 /v1 这一级）", name = p.label())))?;
                return Ok(reply_text(&v));
            }
            Err(ureq::Error::Status(429, _)) if attempt < 6 => {
                std::thread::sleep(Duration::from_secs(wait));
                wait = (wait * 2).min(30);
            }
            Err(ureq::Error::Status(400, resp)) if body.get("temperature").is_some() => {
                let raw = resp.into_string().unwrap_or_default();
                if !raw.contains("temperature") {
                    return Err(msg(t!("{name} 返回错误（{code}）：{detail}", name = p.label(), code = 400, detail = error_detail(&raw))));
                }
                if let Some(o) = body.as_object_mut() {
                    o.remove("temperature");
                }
            }
            Err(e) => return Err(err_of(p, e)),
        }
    }
}

/// choices[0].message.content：一般是字符串，有的服务返回分段数组
fn reply_text(v: &serde_json::Value) -> String {
    let c = &v["choices"][0]["message"]["content"];
    match c {
        serde_json::Value::String(s) => s.clone(),
        serde_json::Value::Array(parts) => parts.iter().filter_map(|x| x["text"].as_str()).collect::<Vec<_>>().join(""),
        _ => String::new(),
    }
}

/// 测试连接：发一句话看能不能回（不发图，不怎么花钱）
pub fn test(p: &LlmProvider) -> AppResult<String> {
    if !p.ready() {
        return Err(msg(t!("要填接口地址和模型名")));
    }
    let r = chat(p, serde_json::json!([{ "type": "text", "text": "Reply with the single word OK." }]))?;
    Ok(strip_think(&r).trim().chars().take(60).collect())
}

// ---------- 发图、提示词、解析 ----------

/// 千问 Qwen2.5-VL 的缩放规则：宽高都是 28 的倍数，总像素不超过 1280×28×28
fn smart_size(w: u32, h: u32) -> (u32, u32) {
    const F: f64 = 28.0;
    const MAX: f64 = 1280.0 * 28.0 * 28.0;
    const MIN: f64 = 4.0 * 28.0 * 28.0;
    let (wf, hf) = (w as f64, h as f64);
    let mut nw = ((wf / F).round() * F).max(F);
    let mut nh = ((hf / F).round() * F).max(F);
    if nw * nh > MAX {
        let beta = (wf * hf / MAX).sqrt();
        nw = ((wf / beta / F).floor() * F).max(F);
        nh = ((hf / beta / F).floor() * F).max(F);
    } else if nw * nh < MIN {
        let beta = (MIN / (wf * hf)).sqrt();
        nw = (wf * beta / F).ceil() * F;
        nh = (hf * beta / F).ceil() * F;
    }
    (nw as u32, nh as u32)
}

/// 图片摆正、缩小后编码成 JPEG dataURL。返回 (dataURL, 原图宽, 高, 发过去的宽, 高)
fn encode(path: &Path, pixel: bool) -> AppResult<(String, f64, f64, f64, f64)> {
    let img = crate::images::decode(path)?;
    let (w, h) = (img.width(), img.height());
    let img = if pixel {
        let (nw, nh) = smart_size(w, h);
        img.resize_exact(nw, nh, image::imageops::FilterType::Triangle)
    } else if w.max(h) > 1280 {
        img.resize(1280, 1280, image::imageops::FilterType::Triangle)
    } else {
        img
    };
    let (sw, sh) = (img.width() as f64, img.height() as f64);
    let mut buf = Vec::new();
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut buf, 85)
        .encode_image(&img.to_rgb8())
        .map_err(|e| msg(t!("图片编码失败：{e}", e = e)))?;
    Ok((format!("data:image/jpeg;base64,{}", crate::ai::b64(&buf)), w as f64, h as f64, sw, sh))
}

/// 让模型按项目类别找目标、只回 JSON。英文写，各家模型都更听话；类别名原样保留
pub(crate) fn prompt(rules: &Rules, fmt: &str, sw: f64, sh: f64) -> String {
    let mut s = String::from("You are a precise object detector for image annotation.\nFind every instance of these classes in the image:\n");
    for c in &rules.classes {
        s.push_str(&format!("- \"{}\"", c.name));
        if !c.description.trim().is_empty() {
            s.push_str(&format!(": {}", c.description.trim()));
        }
        if !c.prompt.trim().is_empty() {
            s.push_str(&format!(" (also known as: {})", c.prompt.trim()));
        }
        s.push('\n');
    }
    if !rules.instructions.trim().is_empty() {
        s.push_str(&format!("Additional rules:\n{}\n", rules.instructions.trim()));
    }
    let (key, desc) = match fmt {
        "yxyx1000" => ("box_2d", "[ymin, xmin, ymax, xmax] normalized to 0-1000".to_string()),
        "pixel" => ("bbox_2d", format!("[x1, y1, x2, y2] in absolute pixel coordinates of this {}x{} image", sw as u32, sh as u32)),
        _ => ("box", "[x1, y1, x2, y2] (top-left and bottom-right corners) normalized to 0-1000 relative to the image width and height".to_string()),
    };
    s.push_str(&format!(
        "Answer with JSON only, no other text:\n{{\"objects\": [{{\"label\": \"<class name>\", \"{key}\": [..], \"confidence\": 0.0-1.0}}]}}\n\
         {key} = {desc}.\n\
         \"label\" must be exactly one of the class names above. One entry per object; do not merge several objects into one box. \
         If none are found, answer {{\"objects\": []}}."
    ));
    s
}

/// 推理类模型会先输出 <think>…</think>，去掉
fn strip_think(s: &str) -> String {
    match (s.find("<think>"), s.find("</think>")) {
        (Some(a), Some(b)) if b > a => format!("{}{}", &s[..a], &s[b + "</think>".len()..]),
        (None, Some(b)) => s[b + "</think>".len()..].to_string(),
        _ => s.to_string(),
    }
}

/// 从回复里找出 JSON：整段就是 JSON、```json 代码块、或者夹在文字中间
fn extract_json(text: &str) -> Option<serde_json::Value> {
    let t = strip_think(text);
    let t = t.trim();
    if let Ok(v) = serde_json::from_str(t) {
        return Some(v);
    }
    if let Some(i) = t.find("```") {
        let rest = &t[i + 3..];
        let rest = rest.strip_prefix("json").or_else(|| rest.strip_prefix("JSON")).unwrap_or(rest);
        if let Some(j) = rest.find("```") {
            if let Ok(v) = serde_json::from_str(rest[..j].trim()) {
                return Some(v);
            }
        }
    }
    let mut pairs = [('{', '}'), ('[', ']')];
    if t.find('[').unwrap_or(usize::MAX) < t.find('{').unwrap_or(usize::MAX) {
        pairs.swap(0, 1);
    }
    for (o, c) in pairs {
        if let (Some(a), Some(b)) = (t.find(o), t.rfind(c)) {
            if b > a {
                if let Ok(v) = serde_json::from_str(&t[a..=b]) {
                    return Some(v);
                }
            }
        }
    }
    None
}

fn num(v: &serde_json::Value) -> Option<f64> {
    v.as_f64().or_else(|| v.as_str()?.trim().parse().ok())
}

/// 模型给的 4 个数换成原图上的像素框 [x, y, w, h]
fn to_px(v: [f64; 4], fmt: &str, w: f64, h: f64, sw: f64, sh: f64) -> Option<[f64; 4]> {
    let [a, b, c, d] = v;
    let (x0, y0, x1, y1) = if fmt == "yxyx1000" { (b, a, d, c) } else { (a, b, c, d) };
    let (sx, sy) = if fmt == "pixel" {
        (w / sw, h / sh)
    } else if v.iter().all(|x| x.abs() <= 1.0) {
        // 有的模型不按要求、给 0–1 的小数
        (w, h)
    } else {
        (w / 1000.0, h / 1000.0)
    };
    let (x0, x1) = ((x0.min(x1) * sx).clamp(0.0, w), (x0.max(x1) * sx).clamp(0.0, w));
    let (y0, y1) = ((y0.min(y1) * sy).clamp(0.0, h), (y0.max(y1) * sy).clamp(0.0, h));
    let r = |x: f64| (x * 100.0).round() / 100.0;
    (x1 - x0 >= 2.0 && y1 - y0 >= 2.0).then(|| [r(x0), r(y0), r(x1 - x0), r(y1 - y0)])
}

/// 解析模型回复：返回 (项目里的类别名, 分数, 原图像素框)。不在类别清单里的丢掉
pub(crate) fn parse_reply(text: &str, fmt: &str, classes: &[String], w: f64, h: f64, sw: f64, sh: f64) -> Vec<(String, f64, [f64; 4])> {
    let Some(v) = extract_json(text) else { return Vec::new() };
    let items: Vec<serde_json::Value> = if let Some(a) = v.as_array() {
        a.clone()
    } else if let Some(a) = ["objects", "detections", "results", "boxes"].iter().find_map(|k| v[*k].as_array()) {
        a.clone()
    } else {
        vec![v.clone()]
    };
    let class_of = |label: &str| -> Option<String> {
        let l = label.trim();
        classes.iter().find(|c| c.as_str() == l).or_else(|| classes.iter().find(|c| c.trim().eq_ignore_ascii_case(l))).cloned()
    };
    items
        .iter()
        .filter_map(|it| {
            let label = ["label", "name", "class", "category"].iter().find_map(|k| it[*k].as_str())?;
            let name = class_of(label)?;
            let raw = ["box", "bbox", "box_2d", "bbox_2d", "bounding_box"].iter().find_map(|k| it[*k].as_array())?;
            let n: Vec<f64> = raw.iter().filter_map(num).collect();
            let b = to_px(n.try_into().ok()?, fmt, w, h, sw, sh)?;
            let score = ["confidence", "score"].iter().find_map(|k| num(&it[*k])).unwrap_or(1.0).clamp(0.0, 1.0);
            Some((name, score, b))
        })
        .collect()
}

/// 用第三方大模型识别一张图，返回 (类别名, 分数, 原图像素框)
pub fn recognize(p: &LlmProvider, path: &Path, rules: &Rules, conf: f64) -> AppResult<Vec<(String, f64, [f64; 4])>> {
    if rules.classes.is_empty() {
        return Err(msg(t!("项目里还没有类别，先在右侧添加类别（可以写上识别说明）")));
    }
    let fmt = p.box_format.as_str();
    let (image, w, h, sw, sh) = encode(path, fmt == "pixel")?;
    let content = serde_json::json!([
        { "type": "image_url", "image_url": { "url": image } },
        { "type": "text", "text": prompt(rules, fmt, sw, sh) },
    ]);
    let reply = chat(p, content)?;
    let names: Vec<String> = rules.classes.iter().map(|c| c.name.clone()).collect();
    let mut out = parse_reply(&reply, fmt, &names, w, h, sw, sh);
    if out.is_empty() && extract_json(&reply).is_none() && !reply.trim().is_empty() {
        let head: String = reply.trim().chars().take(120).collect();
        return Err(msg(t!("{name} 没有按要求返回 JSON：{reply}", name = p.label(), reply = head)));
    }
    out.retain(|(_, s, _)| *s >= conf);
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ai::ClassRule;

    fn classes() -> Vec<String> {
        vec!["安全帽".into(), "Person".into()]
    }

    #[test]
    fn parses_plain_json_xyxy1000() {
        let r = parse_reply(
            r#"{"objects":[{"label":"安全帽","box":[100,200,300,400],"confidence":0.9},{"label":"狗","box":[0,0,500,500]}]}"#,
            "xyxy1000",
            &classes(),
            2000.0,
            1000.0,
            1280.0,
            640.0,
        );
        assert_eq!(r, vec![("安全帽".to_string(), 0.9, [200.0, 200.0, 400.0, 200.0])]);
    }

    #[test]
    fn parses_fenced_array_gemini_order() {
        let text = "好的：\n```json\n[{\"label\": \"person\", \"box_2d\": [100, 200, 500, 600]}]\n```";
        let r = parse_reply(text, "yxyx1000", &classes(), 1000.0, 2000.0, 640.0, 1280.0);
        // y 在前：ymin=100 xmin=200 ymax=500 xmax=600；大小写不同也对应到项目里的「Person」
        assert_eq!(r, vec![("Person".to_string(), 1.0, [200.0, 200.0, 400.0, 800.0])]);
    }

    #[test]
    fn pixel_format_scales_from_sent_image() {
        let text = r#"<think>看一下</think>{"objects":[{"label":"安全帽","bbox_2d":[56,28,112,84]}]}"#;
        // 发过去的是 560x280，原图 2000x1000
        let r = parse_reply(text, "pixel", &classes(), 2000.0, 1000.0, 560.0, 280.0);
        assert_eq!(r[0].2, [200.0, 100.0, 200.0, 200.0]);
    }

    #[test]
    fn fraction_boxes_and_swapped_corners() {
        let r = parse_reply(r#"[{"name":"安全帽","bbox":["0.5","0.5",0.25,0.25],"score":"0.7"}]"#, "xyxy1000", &classes(), 400.0, 200.0, 400.0, 200.0);
        assert_eq!(r, vec![("安全帽".to_string(), 0.7, [100.0, 50.0, 100.0, 50.0])]);
    }

    #[test]
    fn garbage_gives_nothing() {
        assert!(parse_reply("图里没有找到。", "xyxy1000", &classes(), 100.0, 100.0, 100.0, 100.0).is_empty());
        assert!(parse_reply(r#"{"objects":[]}"#, "xyxy1000", &classes(), 100.0, 100.0, 100.0, 100.0).is_empty());
        // 太小的框丢掉
        assert!(parse_reply(r#"[{"label":"安全帽","box":[1,1,2,2]}]"#, "xyxy1000", &classes(), 100.0, 100.0, 100.0, 100.0).is_empty());
    }

    #[test]
    fn smart_size_multiple_of_28_and_capped() {
        let (w, h) = smart_size(4000, 3000);
        assert_eq!((w % 28, h % 28), (0, 0));
        assert!(w as f64 * h as f64 <= 1280.0 * 28.0 * 28.0);
        assert_eq!(smart_size(560, 280), (560, 280));
    }

    #[test]
    fn prompt_lists_classes_and_format() {
        let rules = Rules {
            instructions: "只标戴在头上的".into(),
            classes: vec![ClassRule { id: 1, name: "安全帽".into(), prompt: "hard hat".into(), description: "黄色或白色".into() }],
            rule_set: String::new(),
        };
        let p = prompt(&rules, "yxyx1000", 100.0, 100.0);
        assert!(p.contains("- \"安全帽\": 黄色或白色 (also known as: hard hat)"));
        assert!(p.contains("只标戴在头上的"));
        assert!(p.contains("box_2d"));
    }

    #[test]
    fn endpoint_and_error_detail() {
        let mut p = LlmProvider { url: "https://api.example.com/v1/".into(), ..Default::default() };
        assert_eq!(endpoint(&p), "https://api.example.com/v1/chat/completions");
        p.url = "http://localhost:11434/v1/chat/completions".into();
        assert_eq!(endpoint(&p), "http://localhost:11434/v1/chat/completions");
        assert_eq!(error_detail(r#"{"error":{"message":"bad key"}}"#), "bad key");
        assert_eq!(error_detail(r#"[{"error":{"message":"quota"}}]"#), "quota");
    }
}
