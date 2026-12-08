export type ParsedSlashCommand =
  | { command: 'tasks' }
  | { command: 'cost'; period: 'today' | 'week' }
  | { command: 'model'; alias?: string }
  | { command: 'stop'; target: 'current' | 'all' | number }
  | { command: 'new'; title?: string }
  | { command: 'reset' }
  | { command: 'focus'; shortId: number | null }
  | { command: 'mute'; duration: string }
  | { command: 'audit'; filter?: 'denied' }
  | { command: 'skill'; subcommand: string; args: string[] }
  | { command: 'diag'; target?: string; debugModule?: string; debugTtlSec?: number }
  | { command: 'invalid'; raw: string; usage: string };

/**
 * FR-DT-04 Slash 快捷指令解析器（进入 LLM 前零 Token 拦截）
 */
export function parseSlashCommand(text: string): ParsedSlashCommand | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith('/')) return null;

  const parts = trimmed.split(/\s+/);
  const cmd = parts[0]?.toLowerCase();
  const arg1 = parts[1];
  const arg2 = parts[2];

  switch (cmd) {
    case '/tasks':
      return { command: 'tasks' };
    case '/cost': {
      const period = arg1 === 'week' ? 'week' : 'today';
      return { command: 'cost', period };
    }
    case '/model':
      return arg1 ? { command: 'model', alias: arg1 } : { command: 'model' };
    case '/stop': {
      if (!arg1) return { command: 'stop', target: 'current' };
      if (arg1.toLowerCase() === 'all') return { command: 'stop', target: 'all' };
      const m = arg1.match(/^#?(\d+)$/);
      if (m?.[1]) return { command: 'stop', target: Number.parseInt(m[1], 10) };
      return { command: 'invalid', raw: trimmed, usage: '用法: /stop [#id|all]' };
    }
    case '/new': {
      const title = parts.slice(1).join(' ').trim();
      return title ? { command: 'new', title } : { command: 'new' };
    }
    case '/reset':
      return { command: 'reset' };
    case '/focus': {
      if (!arg1 || arg1.toLowerCase() === 'clear' || arg1.toLowerCase() === 'main') {
        return { command: 'focus', shortId: null };
      }
      const m = arg1.match(/^#?(\d+)$/);
      if (m?.[1]) return { command: 'focus', shortId: Number.parseInt(m[1], 10) };
      return { command: 'invalid', raw: trimmed, usage: '用法: /focus <#id|clear>' };
    }
    case '/mute':
      return { command: 'mute', duration: arg1 ?? '30m' };
    case '/audit':
      return arg1 === 'denied' ? { command: 'audit', filter: 'denied' } : { command: 'audit' };
    case '/skill':
      return { command: 'skill', subcommand: arg1 ?? 'list', args: parts.slice(2) };
    case '/diag': {
      if (arg1 === 'debug' && arg2) {
        const ttlArg = parts[3] ?? '15m';
        const ttlMatch = ttlArg.match(/^(\d+)([sm]?)$/i);
        let ttlSec = 900;
        if (ttlMatch?.[1]) {
          const n = Number.parseInt(ttlMatch[1], 10);
          ttlSec = ttlMatch[2]?.toLowerCase() === 's' ? n : n * 60;
        }
        return { command: 'diag', debugModule: arg2, debugTtlSec: ttlSec };
      }
      return arg1 ? { command: 'diag', target: arg1 } : { command: 'diag' };
    }
    default:
      return null;
  }
}
