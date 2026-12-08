import { describe, expect, it } from 'vitest';
import { PolicyConfigSchema } from '@powerstation/shared';
import { getByPath, setByPath } from './SchemaForm';
import { validateYamlWithZod } from './YamlCodeEditor';

describe('T1.12 SchemaForm path helpers & CodeMirror Zod YAML validation', () => {
  it('reads and immutably updates nested paths', () => {
    const initial = { budget: { daily_soft_limit_usd: 4 } };
    expect(getByPath(initial, 'budget.daily_soft_limit_usd')).toBe(4);
    const updated = setByPath(initial, 'budget.daily_soft_limit_usd', 3.5);
    expect(getByPath(updated, 'budget.daily_soft_limit_usd')).toBe(3.5);
    expect(getByPath(initial, 'budget.daily_soft_limit_usd')).toBe(4);
  });

  it('validates raw YAML against PolicyConfigSchema redlines', () => {
    const validRes = validateYamlWithZod('version: "1.0"\ndefault_tier: 1\n', PolicyConfigSchema);
    expect(validRes.valid).toBe(true);

    const badTimeout = validateYamlWithZod(
      'version: "1.0"\napproval:\n  on_timeout: "approve"\n',
      PolicyConfigSchema,
    );
    expect(badTimeout.valid).toBe(false);
    expect(badTimeout.errors.length).toBeGreaterThan(0);

    const badSyntax = validateYamlWithZod('version: [unclosed', PolicyConfigSchema);
    expect(badSyntax.valid).toBe(false);
  });
});
