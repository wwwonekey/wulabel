// 设置页「第三方 AI」：填 OpenAI 兼容接口的地址、Key、模型名，标注页「AI 辅助 → AI 平台」里就能选
import { useEffect, useState } from "react";
import { App, Button, Input, Select, Space, Tag } from "antd";
import { DeleteOutlined, PlusOutlined } from "@ant-design/icons";
import { api, errText, LlmProvider, Settings } from "../api";
import { t } from "../i18n";

interface Preset {
  preset: string;
  name: string;
  url: string;
  model: string;
  boxFormat: string;
  /** 填写提示 */
  hint: string;
}

const PRESETS: Preset[] = [
  {
    preset: "qwen",
    name: t("通义千问"),
    url: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    model: "qwen3-vl-plus",
    boxFormat: "xyxy1000",
    hint: t("在阿里云百炼控制台创建 API Key。国际站账号把地址里的 dashscope 换成 dashscope-intl。千问 2.5 的模型（qwen-vl-max、qwen2.5-vl-…）框的格式选「像素坐标」"),
  },
  {
    preset: "doubao",
    name: t("豆包（火山方舟）"),
    url: "https://ark.cn-beijing.volces.com/api/v3",
    model: "",
    boxFormat: "xyxy1000",
    hint: t("在火山方舟控制台创建 API Key，模型名填方舟里开通的视觉理解模型（doubao-seed 系列）的模型 ID 或接入点 ID"),
  },
  {
    preset: "gemini",
    name: "Gemini",
    url: "https://generativelanguage.googleapis.com/v1beta/openai",
    model: "gemini-2.5-flash",
    boxFormat: "yxyx1000",
    hint: t("在 Google AI Studio 创建 API Key"),
  },
  {
    preset: "openai",
    name: "OpenAI",
    url: "https://api.openai.com/v1",
    model: "gpt-4.1-mini",
    boxFormat: "xyxy1000",
    hint: t("GPT 系列能认出东西，但框的位置往往偏，更适合先粗标再人工修"),
  },
  {
    preset: "ollama",
    name: t("Ollama（本机）"),
    url: "http://localhost:11434/v1",
    model: "qwen3-vl:8b",
    boxFormat: "xyxy1000",
    hint: t("本机装好 Ollama 并拉取视觉模型（如 ollama pull qwen3-vl:8b），不用 Key，图片不出电脑"),
  },
  {
    preset: "custom",
    name: t("其他（OpenAI 兼容接口）"),
    url: "",
    model: "",
    boxFormat: "xyxy1000",
    hint: t("支持 OpenAI 格式 /chat/completions、能看图的模型都可以，地址填到 /v1 这一级"),
  },
];

const FORMATS = [
  { value: "xyxy1000", label: t("[x1, y1, x2, y2]，0–1000（千问 3、豆包等）") },
  { value: "yxyx1000", label: t("[y1, x1, y2, x2], 0–1000 (Gemini)") },
  { value: "pixel", label: t("像素坐标（千问 2.5）") },
];

const presetOf = (p: LlmProvider) => PRESETS.find((x) => x.preset === p.preset) ?? PRESETS[PRESETS.length - 1];

export default function LlmProviders({ settings, onSaved }: { settings: Settings; onSaved: () => void }) {
  const { message } = App.useApp();
  const [list, setList] = useState<LlmProvider[]>(settings.llmProviders ?? []);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState<string | null>(null);

  useEffect(() => {
    if (!dirty) setList(settings.llmProviders ?? []);
  }, [settings, dirty]);

  const change = (id: string, patch: Partial<LlmProvider>) => {
    setList((l) => l.map((p) => (p.id === id ? { ...p, ...patch } : p)));
    setDirty(true);
  };

  const add = (preset: string) => {
    const x = PRESETS.find((p) => p.preset === preset) ?? PRESETS[PRESETS.length - 1];
    const id = `${x.preset}-${Date.now().toString(36)}`;
    setList((l) => [...l, { id, name: x.preset === "custom" ? "" : x.name, preset: x.preset, url: x.url, key: "", model: x.model, boxFormat: x.boxFormat }]);
    setDirty(true);
  };

  const remove = (id: string) => {
    setList((l) => l.filter((p) => p.id !== id));
    setDirty(true);
  };

  const save = async () => {
    setSaving(true);
    try {
      const clean = list.map((p) => ({ ...p, name: p.name.trim(), url: p.url.trim(), key: p.key.trim(), model: p.model.trim() }));
      await api.saveSettings({ ...settings, llmProviders: clean });
      setDirty(false);
      onSaved();
      const missing = clean.find((p) => !p.url || !p.model);
      if (missing) message.warning(t("已保存。「{name}」还没填接口地址或模型名，标注页里不会出现", { name: missing.name || missing.model || t("未命名") }));
      else message.success(t("已保存，到标注页「AI 辅助 → AI 平台」里选用"));
    } catch (e) {
      message.error(errText(e));
    } finally {
      setSaving(false);
    }
  };

  const test = async (p: LlmProvider) => {
    setTesting(p.id);
    try {
      const r = await api.llmTest({ ...p, url: p.url.trim(), key: p.key.trim(), model: p.model.trim() });
      message.success(t("连接成功，模型回复：{reply}", { reply: r || "-" }));
    } catch (e) {
      message.error(errText(e));
    } finally {
      setTesting(null);
    }
  };

  return (
    <div className="card" style={{ marginBottom: 16 }}>
      <h2 style={{ fontSize: 15, marginTop: 0 }}>{t("第三方 AI")}</h2>
      <p className="muted" style={{ marginTop: 0 }}>
        {t("用你自己的 API Key 接通义千问、豆包、Gemini、OpenAI、本机 Ollama 等能看图的大模型（OpenAI 兼容接口）。标注页「AI 辅助 → AI 平台」里选它，按项目类别和识别说明自动画框。图片会发给你选的服务商，费用按服务商的价格算；框准不准要看模型，先在一张图上试。")}
      </p>
      <Space direction="vertical" style={{ width: "100%" }}>
        {list.map((p) => {
          const pre = presetOf(p);
          return (
            <div key={p.id} style={{ border: "1px solid var(--line)", borderRadius: 8, padding: 12 }}>
              <div className="row" style={{ justifyContent: "space-between", marginBottom: 8 }}>
                <Space>
                  <Input
                    value={p.name}
                    placeholder={t("名称")}
                    style={{ width: 200 }}
                    onChange={(e) => change(p.id, { name: e.target.value })}
                  />
                  <Tag>{pre.name}</Tag>
                </Space>
                <Space>
                  <Button size="small" loading={testing === p.id} onClick={() => test(p)}>
                    {t("测试连接")}
                  </Button>
                  <Button size="small" danger icon={<DeleteOutlined />} onClick={() => remove(p.id)} />
                </Space>
              </div>
              <Space direction="vertical" style={{ width: "100%" }}>
                <Input addonBefore={t("接口地址")} value={p.url} placeholder="https://…/v1" onChange={(e) => change(p.id, { url: e.target.value })} />
                <Input.Password
                  addonBefore="API Key"
                  value={p.key}
                  placeholder={p.preset === "ollama" ? t("本机 Ollama 不用填") : ""}
                  onChange={(e) => change(p.id, { key: e.target.value })}
                />
                <Space.Compact style={{ width: "100%" }}>
                  <Input addonBefore={t("模型名")} value={p.model} onChange={(e) => change(p.id, { model: e.target.value })} />
                  <Select
                    value={p.boxFormat || "xyxy1000"}
                    style={{ width: 300 }}
                    options={FORMATS}
                    onChange={(v) => change(p.id, { boxFormat: v })}
                  />
                </Space.Compact>
                <div className="dim" style={{ fontSize: 12 }}>
                  {pre.hint}
                </div>
              </Space>
            </div>
          );
        })}
        <Space wrap>
          <Select
            value={null}
            placeholder={
              <span>
                <PlusOutlined /> {t("添加服务")}
              </span>
            }
            style={{ width: 220 }}
            options={PRESETS.map((x) => ({ value: x.preset, label: x.name }))}
            onChange={(v) => v && add(v)}
          />
          {(dirty || list.length > 0) && (
            <Button type="primary" disabled={!dirty} loading={saving} onClick={save}>
              {t("保存")}
            </Button>
          )}
          <span className="dim" style={{ fontSize: 12 }}>
            {t("「框的格式」要和模型对上，框整体错位、横竖颠倒时换一个试试")}
          </span>
        </Space>
      </Space>
    </div>
  );
}
