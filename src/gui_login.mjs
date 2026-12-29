import { spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import {
  EXIT_AUTH_OR_VERSION,
  EXIT_ERROR,
  EXIT_OK,
  EXIT_TIMEOUT,
  EXIT_USAGE,
} from './constants.mjs';
import { emitError, emitJSON, getAPIBase, httpJSON, strOr, subMap } from './client.mjs';
import { keyringSet, maskKey } from './keyring.mjs';

const setupHtmlUrl = new URL('./setup_gui.html', import.meta.url);

function openBrowser(url) {
  try {
    let child;
    if (process.platform === 'darwin') {
      child = spawn('open', [url], { detached: true, stdio: 'ignore' });
    } else if (process.platform === 'win32') {
      child = spawn('rundll32', ['url.dll,FileProtocolHandler', url], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
    } else {
      child = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
    }
    child.unref();
  } catch {
    // 无图形环境静默忽略，用户可直接复制终端输出的 127.0.0.1 地址访问
  }
}

function safeTokenMatch(got, expected) {
  const a = Buffer.from(String(got || ''), 'utf8');
  const b = Buffer.from(String(expected || ''), 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export async function verifyAndSaveKey(rawKey, skipVerify = false) {
  const apiKey = (rawKey || '').trim();
  if (!apiKey) {
    return {
      ok: false,
      exitCode: EXIT_USAGE,
      result: { ok: false, error: { code: 'EMPTY_KEY', message: '未输入 API Key', retryable: false } },
    };
  }

  let verifyResp;
  if (skipVerify) {
    verifyResp = {
      user_id: 'local-dev',
      user_name: '本地直写（跳过云端校验）',
      tenant_id: 'local-dev',
      masked_phone: '待云端联调后同步',
      key_prefix: maskKey(apiKey),
    };
  } else {
    const verifyUrl = `${getAPIBase()}/api/cli/auth/verify`;
    const { status, data: resp, error } = await httpJSON('POST', verifyUrl, {}, apiKey, {}, 15_000);
    if (error) {
      return {
        ok: false,
        exitCode: EXIT_ERROR,
        result: {
          ok: false,
          error: {
            code: 'VERIFY_CONNECT_FAILED',
            message: `无法连接云端校验接口：${error.message}`,
            hint: '请检查网络或确认当前环境可访问云端服务；本地联调可加 --skip-verify',
            retryable: true,
          },
        },
      };
    }
    if (status === 426) {
      return {
        ok: false,
        exitCode: EXIT_AUTH_OR_VERSION,
        result: {
          ok: false,
          error: { code: 'CLI_UPGRADE_REQUIRED', message: '当前 CLI 版本过低，请先执行 zvt upgrade', retryable: false },
        },
      };
    }
    if (status === 401 || status === 403) {
      const errObj = subMap(resp, 'error');
      let code = strOr(errObj.code, 'INVALID_API_KEY');
      if (status === 403 && code === 'INVALID_API_KEY') code = 'ACCESS_DENIED';
      return {
        ok: false,
        exitCode: EXIT_AUTH_OR_VERSION,
        result: {
          ok: false,
          error: {
            code,
            message: strOr(errObj.message, 'API Key 无效或对应子账号已被禁用'),
            retryable: false,
          },
        },
      };
    }
    if (status >= 400) {
      return {
        ok: false,
        exitCode: EXIT_ERROR,
        result: {
          ok: false,
          error: { code: 'VERIFY_FAILED', message: `云端校验返回 HTTP ${status}`, retryable: true },
        },
      };
    }
    verifyResp = resp || {};
  }

  try {
    keyringSet(apiKey);
  } catch (err) {
    return {
      ok: false,
      exitCode: EXIT_ERROR,
      result: {
        ok: false,
        error: { code: 'KEYRING_UNAVAILABLE', message: err.message, retryable: false },
      },
    };
  }

  const result = {
    ok: true,
    authenticated: true,
    key_prefix: strOr(verifyResp.key_prefix, maskKey(apiKey)),
    user_id: verifyResp.user_id ?? '',
    user_name: verifyResp.user_name ?? '',
    tenant_id: verifyResp.tenant_id ?? '',
    masked_phone: verifyResp.masked_phone ?? '',
  };
  if (strOr(verifyResp.request_id)) {
    result.request_id = verifyResp.request_id;
  }
  if (skipVerify) {
    result.skip_verify = true;
  }
  return { ok: true, exitCode: EXIT_OK, result };
}

function readRequestBody(req, maxBytes = 16 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('Body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

export async function runGUILogin({ port = 0, noBrowser = false, timeoutSec = 300, skipVerify = false, compact = true }) {
  const csrfToken = randomBytes(16).toString('hex');
  const consoleOrigin = (process.env.ZVT_CONSOLE_URL || '').trim() || getAPIBase() || 'https://voiceagent.zhivita.com';
  const htmlTemplate = readFileSync(setupHtmlUrl, 'utf8');
  const htmlPage = htmlTemplate
    .replaceAll('__ZVT_CSRF_TOKEN__', csrfToken)
    .replaceAll('__ZVT_CONSOLE_KEYS_URL__', `${consoleOrigin.replace(/\/+$/, '')}/console/open-platform/api-keys`);

  let finalResult = null;
  let finalRC = EXIT_TIMEOUT;
  let resolveDone;
  const donePromise = new Promise((resolve) => {
    resolveDone = resolve;
  });

  const server = createServer(async (req, res) => {
    const urlPath = (req.url || '/').split('?')[0];
    if (req.method === 'GET' && (urlPath === '/' || urlPath === '/index.html')) {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(htmlPage);
      return;
    }

    if (urlPath === '/api/local-setup') {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      if (req.method !== 'POST') {
        res.writeHead(405);
        res.end(JSON.stringify({ ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: '仅支持 POST' } }));
        return;
      }
      const gotToken = req.headers['x-zvt-setup-token'] || req.headers['x-zvt-csrf'] || '';
      if (!safeTokenMatch(gotToken, csrfToken)) {
        res.writeHead(403);
        res.end(JSON.stringify({ ok: false, error: { code: 'FORBIDDEN', message: '一次性校验令牌无效' } }));
        return;
      }

      let parsedBody;
      try {
        const raw = await readRequestBody(req);
        parsedBody = JSON.parse(raw);
      } catch {
        res.writeHead(400);
        res.end(JSON.stringify({ ok: false, error: { code: 'BAD_JSON', message: '请求体格式非法' } }));
        return;
      }

      const { ok, exitCode, result } = await verifyAndSaveKey(parsedBody?.api_key, skipVerify);
      if (!ok) {
        res.writeHead(400);
        res.end(JSON.stringify(result));
        return;
      }

      finalResult = result;
      finalRC = exitCode;
      res.writeHead(200);
      res.end(JSON.stringify(result));

      setTimeout(() => resolveDone('completed'), 400);
      return;
    }

    res.writeHead(404);
    res.end('Not Found');
  });

  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', resolve);
    });
  } catch (err) {
    return emitError('GUI_BIND_FAILED', `本地配置页端口绑定失败：${err.message}`, EXIT_ERROR, compact, '', false);
  }

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  const localUrl = `http://127.0.0.1:${actualPort}/`;

  process.stderr.write(`[zvt] 本地图形化配置页已启动：${localUrl}（仅限本机访问，配置完成或 ${timeoutSec}s 后自动关闭）\n`);
  if (!noBrowser) {
    openBrowser(localUrl);
  }

  const timeoutHandle = setTimeout(() => resolveDone('timeout'), Math.max(1, timeoutSec) * 1000);
  await donePromise;
  clearTimeout(timeoutHandle);

  await new Promise((resolve) => server.close(() => resolve()));

  if (!finalResult) {
    return emitError(
      'GUI_LOGIN_TIMEOUT',
      `图形化配置页在 ${timeoutSec}s 内未收到提交，已自动关闭`,
      EXIT_TIMEOUT,
      compact,
      '重新执行 zvt auth login --gui 即可再次打开配置页',
      true,
    );
  }

  emitJSON(finalResult, compact);
  return finalRC;
}
