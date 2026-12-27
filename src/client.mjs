import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import {
  CLI_VERSION,
  DEFAULT_ENDPOINT,
  EXIT_AUTH_OR_VERSION,
  EXIT_ERROR,
  EXIT_OK,
  NPM_PACKAGE_NAME,
  PROTOCOL_VERSION,
  mapErrorExitCode,
} from './constants.mjs';
import { keyringGet } from './keyring.mjs';

export function isTTY() {
  return Boolean(process.stdout && process.stdout.isTTY);
}

export function emitJSON(payload, compact) {
  const text = compact ? JSON.stringify(payload) : JSON.stringify(payload, null, 2);
  process.stdout.write(`${text}\n`);
}

export function emitError(code, message, exitCode, compact, hint = '', retryable = false, extra = null) {
  const errObj = {
    code,
    message,
    retryable,
  };
  if (hint) {
    errObj.hint = hint;
  }
  if (extra && typeof extra === 'object') {
    Object.assign(errObj, extra);
  }
  emitJSON({ ok: false, error: errObj }, compact);
  return exitCode;
}

export function getEndpoint() {
  const raw = (process.env.ZVT_ENDPOINT || '').trim() || DEFAULT_ENDPOINT;
  return raw.replace(/\/+$/, '');
}

export function getAPIBase() {
  const ep = getEndpoint();
  const idx = ep.lastIndexOf('/mcp');
  return idx !== -1 && idx === ep.length - 4 ? ep.slice(0, idx) : ep;
}

export function strOr(val, fallback = '') {
  return typeof val === 'string' && val.trim() !== '' ? val : fallback;
}

export function subMap(obj, key) {
  if (!obj || typeof obj !== 'object') return {};
  const val = obj[key];
  return val && typeof val === 'object' && !Array.isArray(val) ? val : {};
}

export async function httpJSON(method, url, body, apiKey, extraHeaders = {}, timeoutMs = 30_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'X-ZVT-CLI-Version': CLI_VERSION,
    'X-ZVT-Protocol-Version': PROTOCOL_VERSION,
    ...extraHeaders,
  };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  try {
    const resp = await fetch(url, {
      method,
      headers,
      body: body !== null && body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    const rawText = await resp.text();
    let parsed = {};
    if (rawText && rawText.trim() !== '') {
      try {
        parsed = JSON.parse(rawText);
      } catch {
        parsed = { raw: rawText };
      }
    }
    return { status: resp.status, data: parsed, error: null };
  } catch (err) {
    const msg = err?.name === 'AbortError'
      ? `请求超时（>${Math.round(timeoutMs / 1000)}s）`
      : (err?.cause?.message || err?.message || String(err));
    return { status: 0, data: null, error: new Error(msg) };
  } finally {
    clearTimeout(timer);
  }
}

export async function callMCPTool(toolName, args, apiKey, idempotencyKey = '', timeoutMs = 30_000) {
  const params = {
    name: toolName,
    arguments: args || {},
  };
  const headers = {};
  if (idempotencyKey) {
    params._meta = { 'com.zhivita/idempotencyKey': idempotencyKey };
    headers['Idempotency-Key'] = idempotencyKey;
  }

  const rpcReq = {
    jsonrpc: '2.0',
    id: randomUUID(),
    method: 'tools/call',
    params,
  };

  const { status, data: resp, error } = await httpJSON('POST', getEndpoint(), rpcReq, apiKey, headers, timeoutMs);
  if (error) {
    return {
      ok: false,
      exitCode: EXIT_ERROR,
      payload: {
        ok: false,
        error: {
          code: 'NETWORK_ERROR',
          message: `无法连接云端服务（${getEndpoint()}）：${error.message}`,
          retryable: true,
        },
      },
    };
  }

  if (status === 401 || status === 403) {
    const errObj = subMap(resp, 'error');
    let code = strOr(errObj.code, 'UNAUTHORIZED');
    if (status === 403 && code === 'UNAUTHORIZED') {
      code = 'ACCESS_DENIED';
    }
    const msg = strOr(errObj.message, '鉴权失败或子账号无权限，请检查 API Key for Agent');
    const out = {
      ok: false,
      error: { code, message: msg, retryable: false },
    };
    if (strOr(resp?.request_id)) out.request_id = resp.request_id;
    return { ok: false, exitCode: EXIT_AUTH_OR_VERSION, payload: out };
  }

  if (status === 426 || strOr(subMap(resp, 'error').code) === 'CLI_UPGRADE_REQUIRED') {
    const errObj = subMap(resp, 'error');
    const out = {
      ok: false,
      error: {
        code: 'CLI_UPGRADE_REQUIRED',
        message: strOr(errObj.message, `当前 CLI 版本过低已被云端拦截，请执行 zvt upgrade 或 npm install -g ${NPM_PACKAGE_NAME}@latest 升级`),
        hint: `运行 zvt upgrade（或 npm install -g ${NPM_PACKAGE_NAME}@latest）升级至最新版本后重试`,
        retryable: false,
      },
    };
    if (strOr(resp?.request_id)) out.request_id = resp.request_id;
    return { ok: false, exitCode: EXIT_AUTH_OR_VERSION, payload: out };
  }

  if (resp && typeof resp.error === 'object' && resp.error !== null && resp.result == null) {
    const code = strOr(String(resp.error.code ?? ''), 'RPC_ERROR');
    const msg = strOr(resp.error.message, '云端 MCP 调用失败');
    return {
      ok: false,
      exitCode: mapErrorExitCode(code),
      payload: {
        ok: false,
        error: { code, message: msg, retryable: false },
      },
    };
  }

  if (status < 200 || status >= 300) {
    const rawDetail = strOr(resp?.raw, strOr(resp?.message, ''));
    const msg = rawDetail
      ? `云端 MCP 接口返回 HTTP ${status}：${rawDetail}`
      : `云端 MCP 接口返回异常状态 HTTP ${status}（请检查 ZVT_ENDPOINT 是否指向正确的对外 /mcp 网关）`;
    return {
      ok: false,
      exitCode: EXIT_ERROR,
      payload: {
        ok: false,
        error: {
          code: 'MCP_HTTP_ERROR',
          status,
          message: msg,
          retryable: status >= 500,
        },
      },
    };
  }

  const result = (resp && typeof resp.result === 'object' && resp.result !== null) ? resp.result : {};
  let payload = null;
  if (result.structuredContent && typeof result.structuredContent === 'object') {
    payload = result.structuredContent;
  } else if (Array.isArray(result.content) && result.content.length > 0) {
    const first = result.content[0];
    if (first && typeof first.text === 'string') {
      try {
        payload = JSON.parse(first.text);
      } catch {
        payload = { ok: true, text: first.text };
      }
    }
  }
  if (!payload || typeof payload !== 'object') {
    payload = Object.keys(result).length > 0 ? result : (resp || {});
  }

  if (result.isError === true || payload.ok === false) {
    const errObj = subMap(payload, 'error');
    const code = strOr(errObj.code, 'TOOL_ERROR');
    return { ok: false, exitCode: mapErrorExitCode(code), payload };
  }

  if (!('ok' in payload)) {
    payload.ok = true;
  }
  return { ok: true, exitCode: EXIT_OK, payload };
}

export async function runMCPStdioBridge() {
  let apiKey;
  try {
    apiKey = keyringGet();
  } catch (err) {
    process.stderr.write(`[zvt mcp serve] 系统凭据库不可用：${err.message}\n`);
    return EXIT_ERROR;
  }
  if (!apiKey) {
    process.stderr.write('[zvt mcp serve] 本机尚未登录，请先执行 zvt auth login --gui\n');
    return EXIT_AUTH_OR_VERSION;
  }

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const rawLine of rl) {
    const line = rawLine.trim();
    if (!line) continue;
    let reqObj;
    try {
      reqObj = JSON.parse(line);
    } catch {
      continue;
    }
    const { data, error } = await httpJSON('POST', getEndpoint(), reqObj, apiKey, {}, 90_000);
    if (error) {
      if (reqObj.id !== undefined && reqObj.id !== null) {
        process.stdout.write(`${JSON.stringify({
          jsonrpc: '2.0',
          id: reqObj.id,
          error: { code: -32000, message: `云端连接失败：${error.message}` },
        })}\n`);
      }
      continue;
    }
    if (reqObj.id !== undefined && reqObj.id !== null && data) {
      process.stdout.write(`${JSON.stringify(data)}\n`);
    }
  }
  return EXIT_OK;
}
