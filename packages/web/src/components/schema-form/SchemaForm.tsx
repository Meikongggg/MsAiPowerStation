import type { ConfigFieldUiMeta } from '@powerstation/shared';

export function getByPath(obj: Record<string, unknown>, dotPath: string): unknown {
  return dotPath.split('.').reduce<unknown>((acc, key) => {
    if (acc && typeof acc === 'object' && !Array.isArray(acc)) {
      return (acc as Record<string, unknown>)[key];
    }
    return undefined;
  }, obj);
}

export function setByPath(
  obj: Record<string, unknown>,
  dotPath: string,
  value: unknown,
): Record<string, unknown> {
  const clone = structuredClone(obj);
  const parts = dotPath.split('.');
  let cursor: Record<string, unknown> = clone;
  for (let i = 0; i < parts.length - 1; i++) {
    const key = parts[i]!;
    const next = cursor[key];
    if (!next || typeof next !== 'object' || Array.isArray(next)) {
      cursor[key] = {};
    }
    cursor = cursor[key] as Record<string, unknown>;
  }
  const leaf = parts[parts.length - 1];
  if (leaf) cursor[leaf] = value;
  return clone;
}

export interface SchemaFormProps {
  fields: ConfigFieldUiMeta[];
  value: Record<string, unknown>;
  secretStatusMap?: Record<string, { configured: boolean; masked: string | null }>;
  onChange: (next: Record<string, unknown>) => void;
  onUpdateSecret?: (account: string, newSecret: string) => Promise<void>;
}

/**
 * CFG-002 通用 Schema + uiMeta 驱动表单（专攻 hub.yaml 开关、预算阈值与简单集成项）
 */
export function SchemaForm({
  fields,
  value,
  secretStatusMap,
  onChange,
  onUpdateSecret,
}: SchemaFormProps) {
  const sorted = [...fields].sort((a, b) => a.order - b.order);

  return (
    <div className="space-y-4">
      {sorted.map((field) => {
        const current = getByPath(value, field.path);

        if (field.widget === 'toggle') {
          return (
            <label
              key={field.path}
              className="flex items-center justify-between p-3 rounded-lg border border-slate-800 bg-slate-900/60"
            >
              <div>
                <div className="text-sm font-medium text-slate-100">{field.label}</div>
                {field.description && (
                  <div className="text-xs text-slate-400 mt-0.5">{field.description}</div>
                )}
              </div>
              <input
                type="checkbox"
                checked={Boolean(current)}
                onChange={(e) => onChange(setByPath(value, field.path, e.target.checked))}
                className="h-4 w-4 accent-emerald-500"
              />
            </label>
          );
        }

        if (field.widget === 'slider') {
          const numVal = typeof current === 'number' ? current : field.min ?? 0;
          return (
            <div key={field.path} className="p-3 rounded-lg border border-slate-800 bg-slate-900/60">
              <div className="flex items-center justify-between text-sm">
                <span className="font-medium text-slate-100">{field.label}</span>
                <span className="font-mono text-emerald-400">
                  {numVal}
                  {field.unit ? ` ${field.unit}` : ''}
                </span>
              </div>
              {field.description && (
                <div className="text-xs text-slate-400 mt-0.5 mb-2">{field.description}</div>
              )}
              <input
                type="range"
                min={field.min ?? 0}
                max={field.max ?? 100}
                step={field.step ?? 1}
                value={numVal}
                onChange={(e) => onChange(setByPath(value, field.path, Number(e.target.value)))}
                className="w-full accent-emerald-500"
              />
            </div>
          );
        }

        if (field.widget === 'select') {
          return (
            <div key={field.path} className="p-3 rounded-lg border border-slate-800 bg-slate-900/60">
              <label className="block text-sm font-medium text-slate-100 mb-1">{field.label}</label>
              <select
                value={String(current ?? '')}
                onChange={(e) => onChange(setByPath(value, field.path, e.target.value))}
                className="w-full rounded-md bg-slate-950 border border-slate-700 px-3 py-1.5 text-sm text-slate-100"
              >
                {(field.options ?? []).map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>
          );
        }

        if (field.widget === 'secret-keychain') {
          const account = field.keychainAccount ?? field.path;
          const meta = secretStatusMap?.[account];
          return (
            <div key={field.path} className="p-3 rounded-lg border border-slate-800 bg-slate-900/60">
              <div className="flex items-center justify-between">
                <div>
                  <div className="text-sm font-medium text-slate-100">{field.label}</div>
                  <div className="text-xs text-slate-400 font-mono">Keychain: {account}</div>
                </div>
                <span
                  className={`text-xs px-2 py-0.5 rounded-full ${
                    meta?.configured
                      ? 'bg-emerald-950 text-emerald-300 border border-emerald-800'
                      : 'bg-slate-800 text-slate-400'
                  }`}
                >
                  {meta?.configured ? `已配置 (${meta.masked ?? '********'})` : '未配置'}
                </span>
              </div>
              {onUpdateSecret && (
                <form
                  className="mt-2 flex gap-2"
                  onSubmit={(e) => {
                    e.preventDefault();
                    const input = e.currentTarget.elements.namedItem('secretVal') as HTMLInputElement | null;
                    if (input?.value.trim()) {
                      void onUpdateSecret(account, input.value.trim()).then(() => {
                        input.value = '';
                      });
                    }
                  }}
                >
                  <input
                    name="secretVal"
                    type="password"
                    autoComplete="off"
                    placeholder="输入新凭据写入 macOS Keychain（永不回显明文）"
                    className="flex-1 rounded-md bg-slate-950 border border-slate-700 px-3 py-1 text-xs text-slate-100"
                  />
                  <button
                    type="submit"
                    className="px-3 py-1 rounded-md bg-emerald-700 hover:bg-emerald-600 text-xs font-medium text-white"
                  >
                    更新密钥
                  </button>
                </form>
              )}
            </div>
          );
        }

        return (
          <div key={field.path} className="p-3 rounded-lg border border-slate-800 bg-slate-900/60">
            <label className="block text-sm font-medium text-slate-100 mb-1">{field.label}</label>
            {field.description && (
              <div className="text-xs text-slate-400 mb-1.5">{field.description}</div>
            )}
            <input
              type={field.widget === 'number' ? 'number' : 'text'}
              value={current === undefined || current === null ? '' : String(current)}
              onChange={(e) =>
                onChange(
                  setByPath(
                    value,
                    field.path,
                    field.widget === 'number' ? Number(e.target.value) : e.target.value,
                  ),
                )
              }
              className="w-full rounded-md bg-slate-950 border border-slate-700 px-3 py-1.5 text-sm text-slate-100 font-mono"
            />
          </div>
        );
      })}
    </div>
  );
}
