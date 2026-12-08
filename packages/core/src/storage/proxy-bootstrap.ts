import { execFileSync } from 'node:child_process';
import { EnvHttpProxyAgent, setGlobalDispatcher } from 'undici';

export interface ResolvedProxyConfig {
  httpProxy?: string;
  httpsProxy?: string;
  noProxy: string;
  source: 'env' | 'macos_scutil' | 'none';
}

const DEFAULT_NO_PROXY = 'localhost,127.0.0.1,::1,.dingtalk.com';

function detectMacOsSystemProxy(): { httpProxy?: string; httpsProxy?: string } {
  if (process.platform !== 'darwin') return {};
  try {
    const out = execFileSync('/usr/sbin/scutil', ['--proxy'], {
      encoding: 'utf8',
      timeout: 1500,
    });
    const getVal = (key: string): string | undefined => {
      const m = out.match(new RegExp(`^\\s*${key}\\s*:\\s*(.+)$`, 'm'));
      return m?.[1]?.trim();
    };
    const httpEnabled = getVal('HTTPEnable') === '1';
    const httpHost = getVal('HTTPProxy');
    const httpPort = getVal('HTTPPort');
    const httpsEnabled = getVal('HTTPSEnable') === '1';
    const httpsHost = getVal('HTTPSProxy');
    const httpsPort = getVal('HTTPSPort');

    const httpProxy = httpEnabled && httpHost && httpPort ? `http://${httpHost}:${httpPort}` : undefined;
    const httpsProxy =
      httpsEnabled && httpsHost && httpsPort ? `http://${httpsHost}:${httpsPort}` : httpProxy;

    return {
      ...(httpProxy ? { httpProxy } : {}),
      ...(httpsProxy ? { httpsProxy } : {}),
    };
  } catch {
    return {};
  }
}

/**
 * 为 Node 22 内置 fetch (undici) 启用全局代理支持：
 * 1. 优先尊重环境变量 HTTPS_PROXY / HTTP_PROXY；
 * 2. 若未设置，则在 macOS 上自动读取 `scutil --proxy`（兼容 Clash/Surge 等本机代理）；
 * 3. 默认对 localhost / 127.0.0.1 / .dingtalk.com 绕过代理直连。
 */
export function configureGlobalFetchProxy(): ResolvedProxyConfig {
  const envHttp = process.env.HTTP_PROXY || process.env.http_proxy;
  const envHttps = process.env.HTTPS_PROXY || process.env.https_proxy;
  const envNoProxy = process.env.NO_PROXY || process.env.no_proxy;
  const noProxy = envNoProxy ? `${envNoProxy},${DEFAULT_NO_PROXY}` : DEFAULT_NO_PROXY;

  if (envHttp || envHttps) {
    setGlobalDispatcher(
      new EnvHttpProxyAgent({
        ...(envHttp ? { httpProxy: envHttp } : {}),
        ...(envHttps ? { httpsProxy: envHttps } : {}),
        noProxy,
      }),
    );
    return {
      ...(envHttp ? { httpProxy: envHttp } : {}),
      ...(envHttps ? { httpsProxy: envHttps } : {}),
      noProxy,
      source: 'env',
    };
  }

  const mac = detectMacOsSystemProxy();
  if (mac.httpProxy || mac.httpsProxy) {
    setGlobalDispatcher(
      new EnvHttpProxyAgent({
        ...(mac.httpProxy ? { httpProxy: mac.httpProxy } : {}),
        ...(mac.httpsProxy ? { httpsProxy: mac.httpsProxy } : {}),
        noProxy,
      }),
    );
    return {
      ...(mac.httpProxy ? { httpProxy: mac.httpProxy } : {}),
      ...(mac.httpsProxy ? { httpsProxy: mac.httpsProxy } : {}),
      noProxy,
      source: 'macos_scutil',
    };
  }

  return { noProxy, source: 'none' };
}
