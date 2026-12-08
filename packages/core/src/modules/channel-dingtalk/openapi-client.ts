import { HubError } from '@powerstation/shared';

export type FetchLike = typeof fetch;

export interface DingTalkOpenApiConfig {
  appKey: string;
  appSecret: string;
  robotCode: string;
  apiBaseUrl?: string;
  fetchFn?: FetchLike;
}

export interface DingTalkApiErrorDetails {
  status: number;
  code?: string;
  body: string;
}

/**
 * 钉钉 cardParamMap 全字符串序列化铁律（design/dingtalk_card_schemas.md 0.3）
 */
export function serializeCardParams(input: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(input)) {
    if (v === undefined || v === null) {
      out[k] = '';
    } else if (typeof v === 'string') {
      out[k] = v;
    } else if (typeof v === 'boolean' || typeof v === 'number') {
      out[k] = String(v);
    } else {
      out[k] = JSON.stringify(v);
    }
  }
  return out;
}

export class DingTalkOpenApiClient {
  private readonly appKey: string;
  private readonly appSecret: string;
  private readonly robotCode: string;
  private readonly apiBaseUrl: string;
  private readonly fetchFn: FetchLike;

  private cachedToken: { token: string; expiresAtMs: number } | null = null;
  private inFlightTokenPromise: Promise<string> | null = null;

  constructor(config: DingTalkOpenApiConfig) {
    this.appKey = config.appKey;
    this.appSecret = config.appSecret;
    this.robotCode = config.robotCode;
    this.apiBaseUrl = (config.apiBaseUrl ?? 'https://api.dingtalk.com').replace(/\/$/, '');
    this.fetchFn = config.fetchFn ?? fetch;
  }

  /** AccessToken Singleflight 缓存（7200s 有效，提前 300s 刷新） */
  async getAccessToken(nowMs = Date.now()): Promise<string> {
    if (this.cachedToken && nowMs < this.cachedToken.expiresAtMs - 300_000) {
      return this.cachedToken.token;
    }
    if (this.inFlightTokenPromise) {
      return this.inFlightTokenPromise;
    }

    this.inFlightTokenPromise = (async () => {
      const resp = await this.fetchFn(`${this.apiBaseUrl}/v1.0/oauth2/accessToken`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ appKey: this.appKey, appSecret: this.appSecret }),
      });
      const text = await resp.text();
      if (!resp.ok) {
        throw new HubError(
          'DT_CARD_DELIVER_FAILED',
          `DingTalk accessToken request failed (${resp.status}): ${text}`,
          resp.status,
          resp.status >= 500 || resp.status === 429,
        );
      }
      const parsed = JSON.parse(text) as { accessToken?: string; expireIn?: number };
      if (!parsed.accessToken) {
        throw new HubError('DT_CARD_DELIVER_FAILED', 'DingTalk accessToken response missing token', 502);
      }
      const ttlMs = (parsed.expireIn ?? 7200) * 1000;
      this.cachedToken = { token: parsed.accessToken, expiresAtMs: nowMs + ttlMs };
      return parsed.accessToken;
    })().finally(() => {
      this.inFlightTokenPromise = null;
    });

    return this.inFlightTokenPromise;
  }

  async createAndDeliver(params: {
    cardTemplateId: string;
    outTrackId: string;
    spaceType: 'IM_ROBOT' | 'IM_GROUP';
    spaceId: string;
    cardParamMap: Record<string, unknown>;
  }): Promise<{ processQueryKey?: string }> {
    const openSpaceId =
      params.spaceType === 'IM_ROBOT'
        ? `dtv1.card//IM_ROBOT.${params.spaceId}`
        : `dtv1.card//IM_GROUP.${params.spaceId}`;

    const body: Record<string, unknown> = {
      cardTemplateId: params.cardTemplateId,
      outTrackId: params.outTrackId,
      callbackType: 'STREAM',
      openSpaceId,
      cardData: {
        cardParamMap: serializeCardParams(params.cardParamMap),
      },
    };
    if (params.spaceType === 'IM_ROBOT') {
      body['imRobotOpenDeliverModel'] = { spaceType: 'IM_ROBOT' };
    } else {
      body['imGroupOpenDeliverModel'] = { robotCode: this.robotCode };
    }

    return this.requestJson('POST', '/v1.0/card/instances/createAndDeliver', body);
  }

  async streamCardUpdate(params: {
    outTrackId: string;
    guid: string;
    key: string;
    content: string;
    isFull?: boolean;
    isFinalize?: boolean;
    isError?: boolean;
  }): Promise<void> {
    await this.requestJson('PUT', '/v1.0/card/streaming', {
      outTrackId: params.outTrackId,
      guid: params.guid,
      key: params.key,
      content: params.content,
      isFull: params.isFull ?? true,
      isFinalize: params.isFinalize ?? false,
      isError: params.isError ?? false,
    });
  }

  async updateCardInstance(params: {
    outTrackId: string;
    cardParamMap: Record<string, unknown>;
  }): Promise<void> {
    await this.requestJson('PUT', '/v1.0/card/instances', {
      outTrackId: params.outTrackId,
      cardUpdateOptions: { updateCardDataByKey: true },
      cardData: {
        cardParamMap: serializeCardParams(params.cardParamMap),
      },
    });
  }

  async sendRobotMarkdown(params: {
    spaceType: 'IM_ROBOT' | 'IM_GROUP';
    spaceId: string;
    title: string;
    text: string;
  }): Promise<{ processQueryKey?: string }> {
    const msgParam = JSON.stringify({ title: params.title, text: params.text });
    if (params.spaceType === 'IM_ROBOT') {
      return this.requestJson('POST', '/v1.0/robot/oToMessages/batchSend', {
        robotCode: this.robotCode,
        userIds: [params.spaceId],
        msgKey: 'sampleMarkdown',
        msgParam,
      });
    }
    return this.requestJson('POST', '/v1.0/robot/groupMessages/send', {
      robotCode: this.robotCode,
      openConversationId: params.spaceId,
      msgKey: 'sampleMarkdown',
      msgParam,
    });
  }

  private async requestJson<T>(
    method: 'POST' | 'PUT' | 'GET',
    endpoint: string,
    payload: Record<string, unknown>,
  ): Promise<T> {
    const token = await this.getAccessToken();
    const resp = await this.fetchFn(`${this.apiBaseUrl}${endpoint}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        'x-acs-dingtalk-access-token': token,
      },
      body: JSON.stringify(payload),
    });

    const text = await resp.text();
    if (!resp.ok) {
      let code: string | undefined;
      try {
        const parsed = JSON.parse(text) as { code?: string };
        code = parsed.code;
      } catch {
        // non-json error body
      }
      const details: DingTalkApiErrorDetails = {
        status: resp.status,
        body: text,
        ...(code !== undefined ? { code } : {}),
      };
      const errCode = resp.status === 429 ? 'DT_CARD_RATE_LIMITED' : 'DT_CARD_DELIVER_FAILED';
      throw new HubError(
        errCode,
        `DingTalk ${method} ${endpoint} failed (${resp.status}): ${code ?? text}`,
        resp.status,
        resp.status === 429 || resp.status >= 500,
        details,
      );
    }

    return text ? (JSON.parse(text) as T) : ({} as T);
  }
}
