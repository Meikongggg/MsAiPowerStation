import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Code2,
  History,
  RefreshCw,
  RotateCcw,
  Save,
  SlidersHorizontal,
} from 'lucide-react';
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
import { ConfirmDialog } from '../components/ConfirmDialog';
import { ModuleToggleCard, type DiscoveredModule } from '../components/ModuleToggleCard';
import { SchemaForm } from '../components/schema-form/SchemaForm';
import { validateYamlWithZod, YamlCodeEditor } from '../components/schema-form/YamlCodeEditor';
import { SegmentedTabs } from '../components/ui/Controls';
import { useToast } from '../components/ui/Toast';

type ConfigDomain = 'dingtalk' | 'models' | 'hub' | 'policy' | 'routing_rules';
type EditorMode = 'form' | 'yaml';

export interface IntegrationsProps {
  openHistoryToken?: number;
}

const DOMAIN_SCHEMA_MAP = {
  dingtalk: DingTalkConfigSchema,
  models: ModelsConfigSchema,
  hub: HubConfigSchema,
  policy: PolicyConfigSchema,
  routing_rules: undefined,
} as const;

const DOMAIN_TABS: Array<{ id: ConfigDomain; label: string; supportsForm: boolean }> = [
  { id: 'dingtalk', label: '钉钉接入', supportsForm: true },
  { id: 'models', label: '大模型与密钥', supportsForm: true },
  { id: 'hub', label: '主人身份与运行态', supportsForm: true },
  { id: 'policy', label: '安全策略', supportsForm: false },
  { id: 'routing_rules', label: '路由规则', supportsForm: false },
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

export function Integrations({ openHistoryToken = 0 }: IntegrationsProps) {
  const toast = useToast();
  const [modules, setModules] = useState<DiscoveredModule[]>([]);
  const [modulesError, setModulesError] = useState<string | null>(null);
  const [secrets, setSecrets] = useState<Record<string, { configured: boolean; masked: string | null }>>({});
  const [activeDomain, setActiveDomain] = useState<ConfigDomain>('dingtalk');
  const [pendingDomain, setPendingDomain] = useState<ConfigDomain | null>(null);
  const [editorMode, setEditorMode] = useState<EditorMode>('form');
  const [rawContent, setRawContent] = useState('');
  const [savedContent, setSavedContent] = useState('');
  const [etag, setEtag] = useState<string | undefined>(undefined);
  const [loadingDomain, setLoadingDomain] = useState(false);
  const [saving, setSaving] = useState(false);
  const [statusMsg, setStatusMsg] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);
  const [conflictMsg, setConflictMsg] = useState<string | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);

  const isDirty = rawContent !== savedContent;

  const loadAll = useCallback(async () => {
    setModulesError(null);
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
    } catch (err) {
      setModulesError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const loadDomain = useCallback(async (domain: ConfigDomain) => {
    setLoadingDomain(true);
    setConflictMsg(null);
    try {
      const res = await apiRequest<{ content: string }>(`/config/${encodeURIComponent(domain)}`);
      setRawContent(res.data.content);
      setSavedContent(res.data.content);
      setEtag(res.etag);
      setStatusMsg(null);
    } catch (err) {
      setStatusMsg({
        kind: 'error',
        text: `加载配置失败：${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setLoadingDomain(false);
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

  useEffect(() => {
    if (openHistoryToken > 0) {
      setHistoryOpen(true);
    }
  }, [openHistoryToken]);

  // 离页保护：存在未保存配置变更时提醒浏览器确认
  useEffect(() => {
    if (!isDirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [isDirty]);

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

  const handleDomainSelect = (next: ConfigDomain) => {
    if (next === activeDomain) return;
    if (isDirty) {
      setPendingDomain(next);
      return;
    }
    setActiveDomain(next);
  };

  const handleFormChange = (nextObj: Record<string, unknown>) => {
    setRawContent(YAML.stringify(nextObj));
  };

  const handleDiscard = () => {
    setRawContent(savedContent);
    setConflictMsg(null);
    setStatusMsg(null);
    toast.info('已放弃未保存更改');
  };

  const handleSaveRaw = async () => {
    const schema = DOMAIN_SCHEMA_MAP[activeDomain];
    if (activeDomain !== 'routing_rules') {
      const check = validateYamlWithZod(rawContent, schema);
      if (!check.valid) {
        const msg = `校验失败：${check.errors.join('；')}`;
        setStatusMsg({ kind: 'error', text: msg });
        toast.error('配置校验未通过', check.errors[0]);
        return;
      }
    }
    setSaving(true);
    setConflictMsg(null);
    try {
      const res = await apiRequest<{ commitSha: string }>(`/config/${encodeURIComponent(activeDomain)}`, {
        method: 'PUT',
        ...(etag ? { ifMatch: etag } : {}),
        body: { content: rawContent },
      });
      setEtag(res.etag);
      setSavedContent(rawContent);
      const shortSha = res.data.commitSha.slice(0, 7);
      const successText =
        activeDomain === 'dingtalk'
          ? `已保存并自动重连钉钉模块（Git 快照 ${shortSha}）`
          : `已保存并生成 Git 快照 (${shortSha})`;
      setStatusMsg({ kind: 'success', text: successText });
      toast.success('配置已保存并热生效', successText);
      void loadAll();
    } catch (err) {
      const status = (err as Error & { status?: number }).status;
      const message = err instanceof Error ? err.message : String(err);
      if (status === 409) {
        setConflictMsg('磁盘上的配置文件已被外部编辑器或其它操作更新（409 ETag 冲突）。');
        toast.warning('检测到配置文件并发冲突 (409)', '请先拉取最新磁盘版本或切至 YAML 源码核对。');
      } else {
        setStatusMsg({ kind: 'error', text: `保存失败：${message}` });
        toast.error('保存配置失败', message);
      }
    } finally {
      setSaving(false);
    }
  };

  const handleUpdateSecret = async (account: string, value: string) => {
    await apiRequest(`/secrets/${encodeURIComponent(account)}`, {
      method: 'PUT',
      body: { value },
    });
    toast.success('凭据已写入 macOS Keychain', account);
    await loadAll();
  };

  const currentTab = DOMAIN_TABS.find((t) => t.id === activeDomain);
  const canUseForm = Boolean(currentTab?.supportsForm && formFields.length > 0);

  return (
    <div className="space-y-6">
      <section className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold text-slate-100">功能模块治理</h2>
            <p className="text-xs text-slate-400 mt-0.5">单模块启停、平滑热重载与一键连通性诊断</p>
          </div>
          <span className="text-xs text-slate-400 font-mono tabular-nums">共 {modules.length} 个模块</span>
        </div>

        {modulesError ? (
          <div className="surface-card rounded-2xl p-4 border-red-500/35 flex flex-wrap items-center justify-between gap-3 text-xs">
            <div className="text-red-200">模块列表加载失败：{modulesError}</div>
            <button
              type="button"
              onClick={() => void loadAll()}
              className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-100 inline-flex items-center gap-1.5 whitespace-nowrap"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              重试加载
            </button>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3.5">
            {modules.map((m) => (
              <ModuleToggleCard key={m.manifest.id} mod={m} onChanged={() => void loadAll()} />
            ))}
          </div>
        )}
      </section>

      <section className="surface-card rounded-2xl p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <SegmentedTabs
              options={DOMAIN_TABS.map((t) => ({ id: t.id, label: t.label }))}
              value={activeDomain}
              onChange={handleDomainSelect}
            />
            {isDirty && (
              <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-amber-500/15 border border-amber-500/35 text-[11px] font-medium text-amber-300 whitespace-nowrap">
                <span className="w-1.5 h-1.5 rounded-full bg-amber-400" />
                有未保存变更
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {canUseForm && (
              <SegmentedTabs
                size="sm"
                options={[
                  { id: 'form', label: '表单填写', icon: <SlidersHorizontal className="w-3.5 h-3.5" /> },
                  { id: 'yaml', label: 'YAML 源码', icon: <Code2 className="w-3.5 h-3.5" /> },
                ]}
                value={editorMode}
                onChange={setEditorMode}
              />
            )}

            {isDirty && (
              <button
                type="button"
                disabled={saving}
                onClick={handleDiscard}
                className="px-3 py-1.5 rounded-lg bg-slate-800/80 hover:bg-slate-700/80 disabled:opacity-50 text-xs text-slate-200 inline-flex items-center gap-1.5 whitespace-nowrap transition-colors"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                放弃更改
              </button>
            )}

            <button
              type="button"
              onClick={() => setHistoryOpen(true)}
              className="px-3 py-1.5 rounded-lg bg-slate-800/80 hover:bg-slate-700/80 text-xs text-slate-200 inline-flex items-center gap-1.5 whitespace-nowrap transition-colors"
            >
              <History className="w-3.5 h-3.5" />
              历史快照与回滚
            </button>
            <button
              type="button"
              disabled={saving || loadingDomain}
              onClick={() => void handleSaveRaw()}
              className={`px-3.5 py-1.5 rounded-lg text-xs font-medium text-white inline-flex items-center gap-1.5 whitespace-nowrap transition-colors disabled:opacity-50 ${
                isDirty
                  ? 'bg-emerald-600 hover:bg-emerald-500 shadow-sm shadow-emerald-950/60'
                  : 'bg-emerald-600/70 hover:bg-emerald-600'
              }`}
            >
              <Save className="w-3.5 h-3.5" />
              {saving ? '保存中...' : '保存并热生效'}
            </button>
          </div>
        </div>

        {conflictMsg && (
          <div
            role="alert"
            className="rounded-xl border border-amber-500/45 bg-amber-950/35 px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs text-amber-100"
          >
            <span className="flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0" />
              {conflictMsg}
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void loadDomain(activeDomain)}
                className="px-2.5 py-1 rounded-lg bg-amber-700/80 hover:bg-amber-600 text-white whitespace-nowrap"
              >
                拉取最新磁盘版本
              </button>
              {editorMode !== 'yaml' && (
                <button
                  type="button"
                  onClick={() => setEditorMode('yaml')}
                  className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 whitespace-nowrap"
                >
                  切至 YAML 手动核对
                </button>
              )}
            </div>
          </div>
        )}

        {statusMsg && (
          <div
            className={`text-xs font-mono rounded-xl px-3.5 py-2 border ${
              statusMsg.kind === 'error'
                ? 'bg-red-950/40 border-red-700/60 text-red-200'
                : 'bg-emerald-950/35 border-emerald-700/50 text-emerald-200'
            }`}
          >
            {statusMsg.text}
          </div>
        )}

        {loadingDomain ? (
          <div className="py-12 text-center text-xs text-slate-400">正在加载配置内容...</div>
        ) : editorMode === 'form' && canUseForm ? (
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

      <ConfirmDialog
        open={pendingDomain !== null}
        title="放弃当前未保存的配置变更？"
        description={`当前配置域「${currentTab?.label ?? activeDomain}」存在尚未保存的修改。切换配置域将丢弃这些更改。`}
        confirmLabel="放弃并切换"
        cancelLabel="留在当前页"
        danger
        onConfirm={() => {
          const next = pendingDomain;
          setPendingDomain(null);
          if (next) setActiveDomain(next);
        }}
        onCancel={() => setPendingDomain(null)}
      />
    </div>
  );
}
