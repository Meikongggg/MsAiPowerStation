import { useCallback, useEffect, useState } from 'react';
import { History, Save } from 'lucide-react';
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

type ConfigDomain = 'hub' | 'models' | 'dingtalk' | 'policy' | 'routing_rules';

const DOMAIN_SCHEMA_MAP = {
  hub: HubConfigSchema,
  models: ModelsConfigSchema,
  dingtalk: DingTalkConfigSchema,
  policy: PolicyConfigSchema,
  routing_rules: undefined,
} as const;

export function Integrations() {
  const [modules, setModules] = useState<DiscoveredModule[]>([]);
  const [secrets, setSecrets] = useState<Record<string, { configured: boolean; masked: string | null }>>({});
  const [activeDomain, setActiveDomain] = useState<ConfigDomain>('models');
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
  }, [activeDomain, loadDomain]);

  const handleSaveRaw = async () => {
    const schema = DOMAIN_SCHEMA_MAP[activeDomain];
    if (activeDomain !== 'routing_rules') {
      const check = validateYamlWithZod(rawContent, schema);
      if (!check.valid) return;
    }
    try {
      const res = await apiRequest<{ commitSha: string }>(`/config/${encodeURIComponent(activeDomain)}`, {
        method: 'PUT',
        ...(etag ? { ifMatch: etag } : {}),
        body: { content: rawContent },
      });
      setEtag(res.etag);
      setStatusMsg(`✅ 已保存并生成 Git 快照 (${res.data.commitSha.slice(0, 7)})`);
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

  const allSecretFields: ConfigFieldUiMeta[] = modules
    .flatMap((m) => m.uiMeta)
    .filter((f) => f.widget === 'secret-keychain');

  return (
    <div className="space-y-6">
      <section className="space-y-3">
        <h2 className="text-sm font-semibold text-slate-200">
          已发现 PowerModule 模块治理（单模块平滑热重启）
        </h2>
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
          {modules.map((m) => (
            <ModuleToggleCard key={m.manifest.id} mod={m} onChanged={() => void loadAll()} />
          ))}
        </div>
      </section>

      {allSecretFields.length > 0 && (
        <section className="space-y-3">
          <h2 className="text-sm font-semibold text-slate-200">
            macOS Keychain 凭据绑定（SchemaForm 自动渲染 · 永不回显明文）
          </h2>
          <SchemaForm
            fields={allSecretFields}
            value={{}}
            secretStatusMap={secrets}
            onChange={() => undefined}
            onUpdateSecret={handleUpdateSecret}
          />
        </section>
      )}

      <section className="rounded-xl border border-slate-800 bg-slate-900/50 p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            {(['models', 'policy', 'hub', 'dingtalk', 'routing_rules'] as const).map((dom) => (
              <button
                key={dom}
                type="button"
                onClick={() => setActiveDomain(dom)}
                className={`px-3 py-1 rounded-md text-xs font-mono ${
                  activeDomain === dom
                    ? 'bg-emerald-700 text-white'
                    : 'bg-slate-800 text-slate-300 hover:bg-slate-700'
                }`}
              >
                {dom}
              </button>
            ))}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setHistoryOpen(true)}
              className="px-3 py-1.5 rounded-md bg-slate-800 hover:bg-slate-700 text-xs text-slate-200 flex items-center gap-1"
            >
              <History className="w-3.5 h-3.5" />
              Git 快照与回滚
            </button>
            <button
              type="button"
              onClick={() => void handleSaveRaw()}
              className="px-3 py-1.5 rounded-md bg-emerald-700 hover:bg-emerald-600 text-xs font-medium text-white flex items-center gap-1"
            >
              <Save className="w-3.5 h-3.5" />
              保存并热生效
            </button>
          </div>
        </div>

        {statusMsg && <div className="text-xs text-slate-300 font-mono">{statusMsg}</div>}

        <YamlCodeEditor
          value={rawContent}
          language={activeDomain === 'routing_rules' ? 'markdown' : 'yaml'}
          {...(DOMAIN_SCHEMA_MAP[activeDomain] ? { schema: DOMAIN_SCHEMA_MAP[activeDomain] } : {})}
          onChange={setRawContent}
        />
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
