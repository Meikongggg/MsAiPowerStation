import path from 'node:path';
import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(import.meta.dirname, '..');

async function lintText(code: string, relativeFilePath: string) {
  const eslint = new ESLint({ cwd: repoRoot });
  const results = await eslint.lintText(code, {
    filePath: path.join(repoRoot, relativeFilePath),
  });
  return results[0]?.messages ?? [];
}

describe('MOD-002 & ARCH-REPO-02 ESLint boundary guards', () => {
  it('blocks direct cross-module import under packages/core/src/modules/*', async () => {
    const messages = await lintText(
      `import { x } from '../model-openai-api/provider.js';\nexport const y = x;\n`,
      'packages/core/src/modules/channel-dingtalk/sample.ts',
    );
    expect(messages.some((m) => m.ruleId === 'powerstation/no-cross-module-import')).toBe(true);
  });

  it('allows intra-module, kernel, and shared imports inside a module', async () => {
    const messages = await lintText(
      [
        `import { a } from './helper.js';`,
        `import { b } from '../../kernel/event-bus.js';`,
        `import { c } from '@powerstation/shared';`,
        `export const ok = [a, b, c];`,
      ].join('\n'),
      'packages/core/src/modules/channel-dingtalk/sample.ts',
    );
    expect(messages.filter((m) => m.ruleId === 'powerstation/no-cross-module-import')).toHaveLength(0);
  });

  it('blocks Node built-in imports in @powerstation/shared', async () => {
    const messages = await lintText(
      `import fs from 'node:fs';\nexport const x = fs;\n`,
      'packages/shared/src/bad.ts',
    );
    expect(messages.some((m) => m.ruleId === 'no-restricted-imports')).toBe(true);
  });

  it('blocks @powerstation/core imports in @powerstation/web and @powerstation/cf-edge', async () => {
    const webMsgs = await lintText(
      `import { getCoreVersion } from '@powerstation/core';\nexport const v = getCoreVersion;\n`,
      'packages/web/src/bad.ts',
    );
    const cfMsgs = await lintText(
      `import { getCoreVersion } from '@powerstation/core';\nexport const v = getCoreVersion;\n`,
      'packages/cf-edge/src/bad.ts',
    );
    expect(webMsgs.some((m) => m.ruleId === 'no-restricted-imports')).toBe(true);
    expect(cfMsgs.some((m) => m.ruleId === 'no-restricted-imports')).toBe(true);
  });
});
