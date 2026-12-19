//! AI 平台辅助标注：用第三方大模型（OpenAI 兼容接口，见 llm.rs）按项目类别和识别规则画框，
//! 结果作为预标注（来源记为 ai）。这里管识别规则（整体规则 + 每个类别的识别说明）、
//! 单张识别、批量预标注，以及把识别出的框转成项目的预测结果。

use serde::{Deserialize, Serialize};

use crate::annotations;
use crate::error::{msg, AppResult};
use crate::project::Project;
use crate::runtime::Runtime;
use crate::training::{self, PredResult, Predictor, PrelabelResult, RawPred};
use crate::t;

/// 项目设置里存整体识别规则的键
const RULES_KEY: &str = "ai_instructions";
/// 整体规则最多多少字
const MAX_INSTRUCTIONS: usize = 1000;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AiModel {
    pub code: String,
    pub name: String,
    pub description: String,
}

fn cut(s: &str, n: usize) -> String {
    s.trim().chars().take(n).collect()
}

/// 标准 base64 编码（带 = 补齐）
pub fn b64(data: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity((data.len() + 2) / 3 * 4);
    for c in data.chunks(3) {
        let n = (c[0] as u32) << 16 | (*c.get(1).unwrap_or(&0) as u32) << 8 | *c.get(2).unwrap_or(&0) as u32;
        out.push(T[(n >> 18) as usize & 63] as char);
        out.push(T[(n >> 12) as usize & 63] as char);
        out.push(if c.len() > 1 { T[(n >> 6) as usize & 63] as char } else { '=' });
        out.push(if c.len() > 2 { T[n as usize & 63] as char } else { '=' });
    }
    out
}

/// 识别结果换成预测结果：类别名对应到项目类别（没有的自动新建）；分割项目用 SAM 把框变成轮廓
pub(crate) fn to_pred(
    p: &Project,
    rt: &Runtime,
    pr: &Predictor,
    image_id: i64,
    found: Vec<(String, f64, [f64; 4])>,
    log: &(dyn Fn(String) + Sync),
) -> AppResult<PredResult> {
    let mut names: Vec<String> = Vec::new();
    for (n, _, _) in &found {
        if !names.contains(n) {
            names.push(n.clone());
        }
    }
    let map = training::class_map(p, &names)?;
    let idx = |n: &str| names.iter().position(|x| x == n).unwrap_or(0);
    let mut raw = RawPred {
        boxes: found.iter().map(|(n, s, b)| [b[0], b[1], b[2], b[3], idx(n) as f64, *s]).collect(),
        ..Default::default()
    };
    if p.meta.task == "segment" && !raw.boxes.is_empty() {
        let bx: Vec<(usize, f64, [f64; 4])> = found.iter().map(|(n, s, b)| (idx(n), *s, *b)).collect();
        match crate::assist::boxes_to_polys(p, rt, pr, image_id, &bx, log) {
            Ok(polys) => raw.polys = polys,
            // SAM 用不了时退回矩形轮廓（task_annotations / 前端会把框转成矩形）
            Err(e) => log(t!("SAM 出轮廓失败，先用矩形：{e}", e = e)),
        }
    }
    Ok(training::to_result(raw, &map))
}

/// 用 AI 平台识别一张图
pub fn detect(
    p: &Project,
    rt: &Runtime,
    pr: &Predictor,
    image_id: i64,
    model: &str,
    conf: f64,
    log: &(dyn Fn(String) + Sync),
) -> AppResult<PredResult> {
    let pv = crate::llm::provider(rt, model)?;
    let (stored, _) = crate::images::locate(p, image_id)?;
    let found = crate::llm::recognize(&pv, &p.resolve(&stored), &rules(p)?, conf)?;
    to_pred(p, rt, pr, image_id, found, log)
}

/// 用 AI 平台批量预标注所有「未标注」且没有标注的图（一张一张发）
pub fn prelabel_all(
    p: &Project,
    rt: &Runtime,
    pr: &Predictor,
    model: &str,
    conf: f64,
    progress: &dyn Fn(usize, usize),
    log: &(dyn Fn(String) + Sync),
) -> AppResult<PrelabelResult> {
    training::prelabel_stop(false);
    let pv = crate::llm::provider(rt, model)?;
    let rules = rules(p)?;
    let items = training::prelabel_targets(p)?;
    let total = items.len();
    let mut result = PrelabelResult { images: 0, boxes: 0 };
    progress(0, total);
    for (n, (id, path)) in items.iter().enumerate() {
        if training::prelabel_stopped() {
            break;
        }
        let r = crate::llm::recognize(&pv, path, &rules, conf).and_then(|found| to_pred(p, rt, pr, *id, found, log));
        let pred = match r {
            Ok(v) => v,
            // 额度用完、Key 不对等错误后面的图也会失败，直接停下，已经标好的保留
            Err(e) => return Err(msg(t!("第 {n} 张出错，已预标注 {done} 张：{e}", n = n + 1, done = result.images, e = e))),
        };
        let anns = training::task_annotations(p, &pred, conf, "ai")?;
        if !anns.is_empty() && annotations::save_predictions(p, *id, &anns)? {
            result.boxes += anns.len();
            result.images += 1;
        }
        progress(n + 1, total);
    }
    Ok(result)
}

// ---------- 识别规则 ----------

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClassRule {
    #[serde(default)]
    pub id: i64,
    pub name: String,
    #[serde(default)]
    pub prompt: String,
    #[serde(default)]
    pub description: String,
}

/// 项目的识别规则：整体规则 + 每个类别的识别说明
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Rules {
    pub instructions: String,
    pub classes: Vec<ClassRule>,
}

pub fn rules(p: &Project) -> AppResult<Rules> {
    let instructions = crate::team::get_setting(p, RULES_KEY)?.unwrap_or_default();
    let classes = annotations::list_labels(p)?
        .into_iter()
        .map(|l| ClassRule { id: l.id, name: l.name, prompt: l.prompt, description: l.description })
        .collect();
    Ok(Rules { instructions, classes })
}

/// 保存规则：instructions 为 None 不改；classes 按类别名改识别说明（不会新增、改名类别）
pub fn save_rules(p: &Project, instructions: Option<&str>, classes: &[ClassRule]) -> AppResult<()> {
    if let Some(s) = instructions {
        let s = cut(s, MAX_INSTRUCTIONS);
        crate::team::set_setting(p, RULES_KEY, &s)?;
    }
    let labels = annotations::list_labels(p)?;
    for c in classes {
        if let Some(l) = labels.iter().find(|l| l.name == c.name) {
            annotations::set_label_description(p, l.id, &c.description)?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_matches_standard() {
        assert_eq!(b64(b""), "");
        assert_eq!(b64(b"f"), "Zg==");
        assert_eq!(b64(b"fo"), "Zm8=");
        assert_eq!(b64(b"foo"), "Zm9v");
        assert_eq!(b64(b"foobar"), "Zm9vYmFy");
    }
}
