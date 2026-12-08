import { CheckCircle2, XCircle } from 'lucide-react';

export interface DiagnosticResult {
  ok: boolean;
  steps: Array<{ name: string; ok: boolean; detail: string }>;
}

export function ConnectivityDiagBar({ result }: { result: DiagnosticResult | null }) {
  if (!result) return null;
  return (
    <div
      className={`rounded-lg border p-3 text-xs space-y-1.5 ${
        result.ok
          ? 'border-emerald-800 bg-emerald-950/40 text-emerald-200'
          : 'border-red-800 bg-red-950/40 text-red-200'
      }`}
    >
      <div className="font-semibold">
        {result.ok ? '✅ 连通性诊断通过' : '❌ 连通性诊断发现异常'}
      </div>
      {result.steps.map((s, idx) => (
        <div key={idx} className="flex items-center gap-2 font-mono">
          {s.ok ? (
            <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
          ) : (
            <XCircle className="w-3.5 h-3.5 text-red-400 shrink-0" />
          )}
          <span className="font-semibold">{s.name}:</span>
          <span className="opacity-90">{s.detail}</span>
        </div>
      ))}
    </div>
  );
}
