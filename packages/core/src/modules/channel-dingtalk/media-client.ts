import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { HubError } from '@powerstation/shared';
import type { DingTalkOpenApiClient, FetchLike } from './openapi-client.js';

const MAX_MEDIA_BYTES = 20 * 1024 * 1024; // 20MB (FR-DT-04)

export class DingTalkMediaClient {
  private readonly openApi: DingTalkOpenApiClient;
  private readonly robotCode: string;
  private readonly fetchFn: FetchLike;
  private readonly apiBaseUrl: string;

  constructor(params: {
    openApi: DingTalkOpenApiClient;
    robotCode: string;
    fetchFn?: FetchLike;
    apiBaseUrl?: string;
  }) {
    this.openApi = params.openApi;
    this.robotCode = params.robotCode;
    this.fetchFn = params.fetchFn ?? fetch;
    this.apiBaseUrl = (params.apiBaseUrl ?? 'https://api.dingtalk.com').replace(/\/$/, '');
  }

  /**
   * 通过 downloadCode 换取下载链接并落盘至 ~/.agent-hub/runs/<run_id>/media/
   * 超过 20MB 拒绝加载到内存。
   */
  async downloadByCode(
    downloadCode: string,
    destDir: string,
    preferredName = 'attachment.bin',
  ): Promise<{ localPath: string; mimeType: string; sizeBytes: number; sha256: string }> {
    const token = await this.openApi.getAccessToken();
    const metaResp = await this.fetchFn(`${this.apiBaseUrl}/v1.0/robot/messageFiles/download`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-acs-dingtalk-access-token': token,
      },
      body: JSON.stringify({
        downloadCode,
        robotCode: this.robotCode,
      }),
    });

    if (!metaResp.ok) {
      throw new HubError(
        'DT_CARD_DELIVER_FAILED',
        `Failed to exchange DingTalk downloadCode (${metaResp.status})`,
        metaResp.status,
      );
    }

    const { downloadUrl } = (await metaResp.json()) as { downloadUrl?: string };
    if (!downloadUrl) {
      throw new HubError('DT_CARD_DELIVER_FAILED', 'DingTalk download response missing downloadUrl', 502);
    }

    const fileResp = await this.fetchFn(downloadUrl);
    if (!fileResp.ok) {
      throw new HubError(
        'DT_CARD_DELIVER_FAILED',
        `Failed to download DingTalk media (${fileResp.status})`,
        fileResp.status,
      );
    }

    const contentLength = Number(fileResp.headers.get('content-length') ?? '0');
    if (contentLength > MAX_MEDIA_BYTES) {
      throw new HubError(
        'WH_PAYLOAD_TOO_LARGE',
        `Media attachment exceeds 20MB limit (${contentLength} bytes)`,
        413,
      );
    }

    const buf = Buffer.from(await fileResp.arrayBuffer());
    if (buf.byteLength > MAX_MEDIA_BYTES) {
      throw new HubError(
        'WH_PAYLOAD_TOO_LARGE',
        `Media attachment exceeds 20MB limit (${buf.byteLength} bytes)`,
        413,
      );
    }

    const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    const safeName = path.basename(preferredName).replace(/[^a-zA-Z0-9._-]/g, '_');
    fs.mkdirSync(destDir, { recursive: true, mode: 0o700 });
    const localPath = path.join(destDir, `${sha256.slice(0, 12)}_${safeName}`);
    fs.writeFileSync(localPath, buf, { mode: 0o600 });

    const mimeType = fileResp.headers.get('content-type') ?? 'application/octet-stream';
    return {
      localPath,
      mimeType,
      sizeBytes: buf.byteLength,
      sha256,
    };
  }
}
