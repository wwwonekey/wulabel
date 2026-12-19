// 识别规则：告诉 AI 平台（第三方大模型）每个类别具体指什么、整体要注意什么
import { useEffect, useState } from "react";
import { Alert, App, Button, Drawer, Empty, Input } from "antd";
import { AiRules, api, ClassRule, errText } from "../api";
import { t } from "../i18n";

interface Props {
  open: boolean;
  onClose: () => void;
  /** 能不能改规则（协作成员可能没有权限） */
  canEdit: boolean;
  /** 规则保存后（类别的识别说明变了）刷新类别列表 */
  onSaved: () => void;
}

export default function AiRulesDrawer({ open, onClose, canEdit, onSaved }: Props) {
  const { message } = App.useApp();
  const [rules, setRules] = useState<AiRules | null>(null);
  const [draft, setDraft] = useState<AiRules | null>(null);
  const [saving, setSaving] = useState(false);

  const load = () =>
    api
      .aiRules()
      .then((r) => {
        setRules(r);
        setDraft(r);
      })
      .catch((e) => message.error(errText(e)));

  useEffect(() => {
    if (open) load();
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  const dirty = !!rules && !!draft && JSON.stringify(rules) !== JSON.stringify(draft);

  const saveDraft = async () => {
    if (!draft) return;
    setSaving(true);
    try {
      await api.aiSaveRules(draft.instructions, draft.classes);
      message.success(t("识别规则已保存"));
      await load();
      onSaved();
    } catch (e) {
      message.error(errText(e));
    } finally {
      setSaving(false);
    }
  };

  const setDesc = (name: string, description: string) =>
    setDraft((d) => (d ? { ...d, classes: d.classes.map((c) => (c.name === name ? { ...c, description } : c)) } : d));

  const classDesc = (c: ClassRule) => (
    <div key={c.name} style={{ marginBottom: 10 }}>
      <div style={{ marginBottom: 4 }}>
        <b>{c.name}</b>
        {c.prompt && <span className="dim" style={{ fontSize: 12 }}> · {c.prompt}</span>}
      </div>
      <Input.TextArea
        autoSize={{ minRows: 1, maxRows: 4 }}
        placeholder={t("这个类别具体指什么、什么情况算 / 不算（可不填）")}
        value={c.description}
        disabled={!canEdit}
        maxLength={500}
        onChange={(e) => setDesc(c.name, e.target.value)}
      />
    </div>
  );

  return (
    <Drawer title={t("识别规则")} open={open} onClose={onClose} width={520} destroyOnHidden>
      {draft && (
        <div onKeyDown={(e) => e.stopPropagation()}>
          <Alert
            type="info"
            showIcon
            style={{ marginBottom: 12 }}
            message={t("用 AI 平台（第三方 AI）识别时，会把这些规则和类别一起发给大模型。写清楚这个类别具体指什么、什么情况算 / 不算，框会准一些。")}
          />
          <div style={{ marginBottom: 6 }}>
            <b>{t("整体规则")}</b> <span className="dim" style={{ fontSize: 12 }}>{t("（对所有类别都适用）")}</span>
          </div>
          <Input.TextArea
            autoSize={{ minRows: 3, maxRows: 8 }}
            placeholder={t("比如：只关注画面里的人和车，忽略海报、屏幕里的内容；夜间画面也要识别")}
            value={draft.instructions}
            disabled={!canEdit}
            maxLength={1000}
            onChange={(e) => setDraft({ ...draft, instructions: e.target.value })}
            style={{ marginBottom: 16 }}
          />
          <div style={{ marginBottom: 8 }}>
            <b>{t("每个类别的识别说明")}</b>
          </div>
          {draft.classes.length === 0 ? <Empty description={t("项目里还没有类别")} /> : draft.classes.map(classDesc)}
          {canEdit ? (
            <Button type="primary" disabled={!dirty} loading={saving} onClick={saveDraft}>
              {t("保存规则")}
            </Button>
          ) : (
            <div className="dim">{t("发起人没有开放修改类别和规则")}</div>
          )}
        </div>
      )}
    </Drawer>
  );
}
