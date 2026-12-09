import { useCallback, useEffect, useMemo, useState } from 'react';
import { Code2, History, Save, SlidersHorizontal } from 'lucide-react';
import YAML from 'yaml';
import {
  DingTalkConfigSchema,
  HubConfigSchema,
  ModelsConfigSchema,
  PolicyConfigSchema,
  type ConfigFieldUiMeta,
} from '@powerstation/shared';
import { apiRequest } from '../lib/api';
import { ConfigGitHistoryModal } from '../components/ConfigGitHistoryModal';
import { ModuleToggleCard, type DiscoveredModule } from '../components/ModuleToggleCard';
import { SchemaForm } from '../components/schema-form/SchemaForm';
import { validateYamlWithZod, YamlCodeEditor } from '../components/schema-form/YamlCodeEditor';

type ConfigDomain = 'dingtalk' | 'models' | 'hub' | 'policy' | 'routing_rules';
type EditorMode = 'form' | 'yaml';

const DOMAIN_SCHEMA_MAP = {
  dingtalk: DingTalkConfigSchema,
  models: ModelsConfigSchema,
  hub: HubConfigSchema,
  policy: PolicyConfigSchema,
  routing_rules: undefined,
} as const;

const DOMAIN_TABS: Array<{ id: ConfigDomain; label: string; supportsForm: boolean }> = [
  { id: 'dingtalk', label: '钉钉接入 (dingtalk)', supportsForm: true },
  { id: 'models', label: '大模型与密钥 (models)', supportsForm: true },
  { id: 'hub', label: '主人身份与运行态 (hub)', supportsForm: true },
  { id: 'policy', label: '安全策略 (policy)', supportsForm: false },
  { id: 'routing_rules', label: '路由规则 (routing_rules)', supportsForm: false },
];

const HUB_FORM_FIELDS: ConfigFieldUiMeta[] = [
  {
    path: 'owner_identities.dingtalk',
    label: '主人钉钉 Staff ID 白名单',
    description: '必填：仅白名单内的钉钉成员可审批高危操作（多个 ID 用英文逗号分隔）',
    widget: 'multi-select',
    group: 'owner',
    order: 10,
    reloadMode: 'hot_swap',
    monotonicTighten: 'none',
  },
  {
    path: 'channels.default_notify',
    label: '默认通知通道',
    widget: 'select',
    options: [
      { label: '钉钉 (dingtalk)', value: 'dingtalk' },
      { label: '飞书 (feishu)', value: 'feishu' },
      { label: '企业微信 (wecom)', value: 'wecom' },
    ],
    group: 'channels',
    order: 20,
    reloadMode: 'hot_swap',
    monotonicTighten: 'none',
  },
  {
    path: 'runtime.log_level',
    label: '基础日志级别',
    widget: 'select',
    options: [
      { label: 'info（推荐）', value: 'info' },
      { label: 'debug', value: 'debug' },
      { label: 'warn', value: 'warn' },
      { label: 'error', value: 'error' },
    ],
    group: 'runtime',
    order: 30,
    reloadMode: 'hot_swap',
    monotonicTighten: 'none',
  },
  {
    path: 'security.config_git_snapshot',
    label: '配置变更自动 Git 快照',
    description: '每次保存配置自动在 ~/.agent-hub/config/.git 生成可回滚提交',
    widget: 'toggle',
    group: 'security',
    order: 40,
    reloadMode: 'hot_swap',
    monotonicTighten: 'none',
  },
];

const MODELS_BASE_FIELDS: ConfigFieldUiMeta[] = [
  {
    path: 'tiers.L1',
    label: 'L1 快速通道模型列表',
    description: '格式 provider:model，例如 gemini_api:gemini-3.5-flash-lite, openai_api:gpt-6-luna（按优先级排序）',
    widget: 'multi-select',
    group: 'tiers',
    order: 40,
    reloadMode: 'hot_swap',
    monotonicTighten: 'none',
  },
  {
    path: 'tiers.L2',
    label: 'L2 主力编码与推理模型列表',
    description: '例如 gemini_api:gemini-3.8-flash, openai_api:gpt-6.2-sol',
    widget: 'multi-select',
    group: 'tiers',
    order: 50,
    reloadMode: 'hot_swap',
    monotonicTighten: 'none',
  },
  {
    path: 'tiers.L3',
    label: 'L3 深度攻坚模型列表',
    description: '例如 gemini_api:gemini-4-carbon, openai_api:o3',
    widget: 'multi-select',
    group: 'tiers',
    order: 60,
    reloadMode: 'hot_swap',
    monotonicTighten: 'none',
  },
  {
    path: 'budget.daily_soft_limit_usd',
    label: '每日预算软上限 (USD)',
    description: '达到此金额后在控制台与通道发送预算预警',
    widget: 'number',
    group: 'budget',
    order: 70,
    reloadMode: 'hot_swap',
    monotonicTighten: 'none',
  },
  {
    path: 'budget.daily_hard_limit_usd',
    label: '每日预算硬上限 (USD)',
    description: '超过后拒绝继续调用付费原厂 API',
    widget: 'number',
    group: 'budget',
    order: 80,
    reloadMode: 'hot_swap',
    monotonicTighten: 'none',
  },
  {
    path: 'budget.per_task_limit_usd',
    label: '单任务预算上限 (USD)',
    widget: 'number',
    group: 'budget',
    order: 90,
    reloadMode: 'hot_swap',
    monotonicTighten: 'none',
  },
];

export function Integrations() {
  const [modules, setModules] = useState<DiscoveredModule[]>([]);
  const [secrets, setSecrets] = useState<Record<string, { configured: boolean; masked: string | null }>>({});
  const [activeDomain, setActiveDomain] = useState<ConfigDomain>('dingtalk');
  const [editorMode, setEditorMode] = useState<EditorMode>('form');
  const [rawContent, setRawContent] = useState('');
  const [etag, setEtag] = useState<string | undefined>(undefined);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);

  const loadAll = useCallback(async () => {
    try {
      const [modsRes, secRes] = await Promise.all([
        apiRequest<{ modules: DiscoveredModule[] }>('/modules'),
        apiRequest<{ secrets: Array<{ account: string; configured: boolean; masked: string | null }> }>('/secrets'),
      ]);
      setModules(modsRes.data.modules);
      const map: Record<string, { configured: boolean; masked: string | null }> = {};
      for (const s of secRes.data.secrets) {
        map[s.account] = { configured: s.configured, masked: s.masked };
      }
      setSecrets(map);
    } catch {
      // ignore unauthenticated boot
    }
  }, []);

  const loadDomain = useCallback(async (domain: ConfigDomain) => {
    try {
      const res = await apiRequest<{ content: string }>(`/config/${encodeURIComponent(domain)}`);
      setRawContent(res.data.content);
      setEtag(res.etag);
      setStatusMsg(null);
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  useEffect(() => {
    void loadDomain(activeDomain);
    const tab = DOMAIN_TABS.find((t) => t.id === activeDomain);
    setEditorMode(tab?.supportsForm ? 'form' : 'yaml');
  }, [activeDomain, loadDomain]);

  const parsedFormValue = useMemo<Record<string, unknown>>(() => {
    try {
      const parsed = YAML.parse(rawContent);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // fall through
    }
    return {};
  }, [rawContent]);

  const formFields = useMemo<ConfigFieldUiMeta[]>(() => {
    if (activeDomain === 'dingtalk') {
      const dtMod = modules.find((m) => m.manifest.id === 'channel-dingtalk');
      return dtMod?.uiMeta ?? [];
    }
    if (activeDomain === 'models') {
      const modelSecretFields = modules
        .filter((m) => m.manifest.kind === 'model_provider')
        .flatMap((m) => m.uiMeta)
        .filter((f) => f.widget === 'secret-keychain')
        .map((f, idx) => ({ ...f, order: 10 + idx * 10 }));
      return [...modelSecretFields, ...MODELS_BASE_FIELDS];
    }
    if (activeDomain === 'hub') {
      return HUB_FORM_FIELDS;
    }
    return [];
  }, [activeDomain, modules]);

  const handleFormChange = (nextObj: Record<string, unknown>) => {
    setRawContent(YAML.stringify(nextObj));
  };

  const handleSaveRaw = async () => {
    const schema = DOMAIN_SCHEMA_MAP[activeDomain];
    if (activeDomain !== 'routing_rules') {
      const check = validateYamlWithZod(rawContent, schema);
      if (!check.valid) {
        setStatusMsg(`❌ 校验失败: ${check.errors.join('；')}`);
        return;
      }
    }
    try {
      const res = await apiRequest<{ commitSha: string }>(`/config/${encodeURIComponent(activeDomain)}`, {
        method: 'PUT',
        ...(etag ? { ifMatch: etag } : {}),
        body: { content: rawContent },
      });
      setEtag(res.etag);
      setStatusMsg(
        activeDomain === 'dingtalk'
          ? `✅ 已保存并自动重连钉钉模块（Git 快照 ${res.data.commitSha.slice(0, 7)}）`
          : `✅ 已保存并生成 Git 快照 (${res.data.commitSha.slice(0, 7)})`,
      );
      void loadAll();
    } catch (err) {
      setStatusMsg(`❌ 保存失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleUpdateSecret = async (account: string, value: string) => {
    await apiRequest(`/secrets/${encodeURIComponent(account)}`, {
      method: 'PUT',
      body: { value },
    });
    await loadAll();
  };

  const currentTab = DOMAIN_TABS.find((t) => t.id === activeDomain);
  const canUseForm = Boolean(currentTab?.supportsForm && formFields.length > 0);

  return (
    <div className="space-y-6">
      <section className="space-y-3">
        <div className="flex items-center justify-between">
          <div>
            <h2 className="text-sm font-semibold text-slate-100">功能模块治理</h2>
            <p className="text-xs text-slate-400 mt-0.5">单模块启停、平滑热重载与一键连通性诊断</p>
          </div>
          <span className="text-xs text-slate-400">共 {modules.length} 个模块</span>
        </div>
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3.5">
          {modules.map((m) => (
            <ModuleToggleCard key={m.manifest.id} mod={m} onChanged={() => void loadAll()} />
          ))}
        </div>
      </section>

      <section className="surface-card rounded-2xl p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            {DOMAIN_TABS.map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveDomain(tab.id)}
                className={`px-3 py-1.5 rounded-md text-xs font-medium ${
                  activeDomain === tab.id
                    ? 'bg-emerald-700 text-white'
                    : 'bg-slate-800 text-slate-300 hover:bg-slate-700'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-2">
            {canUseForm && (
              <div className="inline-flex rounded-md border border-slate-700 bg-slate-950 p-0.5 text-xs">
                <button
                  type="button"
                  onClick={() => setEditorMode('form')}
                  className={`px-2.5 py-1 rounded flex items-center gap-1 ${
                    editorMode === 'form' ? 'bg-slate-800 text-white' : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  <SlidersHorizontal className="w-3.5 h-3.5" />
                  表单填写
                </button>
                <button
                  type="button"
                  onClick={() => setEditorMode('yaml')}
                  className={`px-2.5 py-1 rounded flex items-center gap-1 ${
                    editorMode === 'yaml' ? 'bg-slate-800 text-white' : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  <Code2 className="w-3.5 h-3.5" />
                  YAML 源码
                </button>
              </div>
            )}

            <button
              type="button"
              onClick={() => setHistoryOpen(true)}
              className="px-3 py-1.5 rounded-lg bg-slate-800/80 hover:bg-slate-700/80 text-xs text-slate-200 flex items-center gap-1.5 transition-colors"
            >
              <History className="w-3.5 h-3.5" />
              历史快照与回滚
            </button>
            <button
              type="button"
              onClick={() => void handleSaveRaw()}
              className="px-3.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-xs font-medium text-white flex items-center gap-1.5 shadow-sm shadow-emerald-950/60 transition-colors"
            >
              <Save className="w-3.5 h-3.5" />
              保存并热生效
            </button>
          </div>
        </div>

        {statusMsg && <div className="text-xs text-slate-200 font-mono bg-slate-950/70 border border-slate-800 rounded-md px-3 py-2">{statusMsg}</div>}

        {editorMode === 'form' && canUseForm ? (
          <SchemaForm
            fields={formFields}
            value={parsedFormValue}
            secretStatusMap={secrets}
            onChange={handleFormChange}
            onUpdateSecret={handleUpdateSecret}
          />
        ) : (
          <YamlCodeEditor
            value={rawContent}
            language={activeDomain === 'routing_rules' ? 'markdown' : 'yaml'}
            {...(DOMAIN_SCHEMA_MAP[activeDomain] ? { schema: DOMAIN_SCHEMA_MAP[activeDomain] } : {})}
            onChange={setRawContent}
          />
        )}
      </section>

      <ConfigGitHistoryModal
        domain={activeDomain}
        open={historyOpen}
        onClose={() => setHistoryOpen(false)}
        onRolledBack={() => void loadDomain(activeDomain)}
      />
    </div>
  );
}
