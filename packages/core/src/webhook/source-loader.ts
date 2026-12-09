import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { z } from 'zod';

export const WebhookSourceConfigSchema = z.object({
  source: z.string().min(1),
  enabled: z.boolean().default(true),
  auth: z
    .object({
      type: z.enum(['path_token', 'hmac_sha256', 'bearer', 'none']).default('path_token'),
      secretAccount: z.string().optional(),
      headerName: z.string().optional(),
      signaturePrefix: z.string().optional(),
      timestampHeader: z.string().optional(),
      replayWindowSec: z.number().int().positive().default(300),
    })
    .default({ type: 'path_token', replayWindowSec: 300 }),
  prefilter: z
    .object({
      ignoreHeaders: z.record(z.string(), z.array(z.string())).default({}),
      ignoreActions: z.array(z.string()).default([]),
      ignoreActors: z.array(z.string()).default([]),
    })
    .default({ ignoreHeaders: {}, ignoreActions: [], ignoreActors: [] }),
  rateLimit: z
    .object({
      capacity: z.number().int().positive().default(30),
      refillPerSec: z.number().positive().default(1),
      stormAlertCooldownSec: z.number().int().positive().default(300),
    })
    .default({ capacity: 30, refillPerSec: 1, stormAlertCooldownSec: 300 }),
});

export type WebhookSourceConfig = z.infer<typeof WebhookSourceConfigSchema>;

export interface SourceReloadError {
  file: string;
  message: string;
  tsMs: number;
}

/**
 * FR-WH-02 动态 Webhook 源配置加载器：
 * - 扫描 `~/.agent-hub/config/sources/<source>.yaml`
 * - 热加载校验失败时保留上一份有效配置并记录告警，绝不中断已有源消费
 */
export class WebhookSourceLoader {
  private readonly configs = new Map<string, WebhookSourceConfig>();
  private readonly fileToSource = new Map<string, string>();
  private errors: SourceReloadError[] = [];

  constructor(private readonly sourcesDir: string) {}

  reloadAll(): { loaded: number; errors: SourceReloadError[] } {
    this.errors = [];
    if (!fs.existsSync(this.sourcesDir)) {
      return { loaded: this.configs.size, errors: [] };
    }

    const entries = fs
      .readdirSync(this.sourcesDir)
      .filter((f) => f.endsWith('.yaml') || f.endsWith('.yml'))
      .sort();

    for (const file of entries) {
      const fullPath = path.join(this.sourcesDir, file);
      try {
        const raw = fs.readFileSync(fullPath, 'utf8');
        const parsedYaml = YAML.parse(raw) as unknown;
        const validated = WebhookSourceConfigSchema.parse(parsedYaml);
        this.configs.set(validated.source, validated);
        this.fileToSource.set(file, validated.source);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.errors.push({ file, message, tsMs: Date.now() });
        // Keep previous valid config intact (fail-safe hot reload)
      }
    }

    return { loaded: this.configs.size, errors: [...this.errors] };
  }

  get(source: string): WebhookSourceConfig | undefined {
    return this.configs.get(source);
  }

  list(): WebhookSourceConfig[] {
    return Array.from(this.configs.values());
  }

  getLastErrors(): SourceReloadError[] {
    return [...this.errors];
  }

  getTrackedSourceForFile(file: string): string | undefined {
    return this.fileToSource.get(file);
  }
}
