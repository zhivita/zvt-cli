import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { arch as osArch, platform as osPlatform } from 'node:os';
import { basename } from 'node:path';
import { createInterface } from 'node:readline';
import { parseFlags } from './args.mjs';
import {
  callMCPTool,
  emitError,
  emitJSON,
  getAPIBase,
  getEndpoint,
  httpJSON,
  isTTY,
  runMCPStdioBridge,
  strOr,
  subMap,
} from './client.mjs';
import {
  CLI_VERSION,
  EXIT_AUTH_OR_VERSION,
  EXIT_ERROR,
  EXIT_OK,
  EXIT_TIMEOUT,
  EXIT_USAGE,
  NPM_PACKAGE_NAME,
  PROTOCOL_VERSION,
} from './constants.mjs';
import { runGUILogin, verifyAndSaveKey } from './gui_login.mjs';
import { keyringDelete, keyringGet, maskKey } from './keyring.mjs';
import { cmdUpgrade } from './upgrade.mjs';
import { validateRequirementSpec } from './validator.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function platformLabel() {
  const p = osPlatform() === 'win32' ? 'windows' : osPlatform();
  const a = osArch() === 'x64' ? 'amd64' : osArch();
  return `${p}/${a}`;
}

function printUsage() {
  process.stderr.write(`ZhiVita Voice Agent 本地一体 CLI（zvt / zhivita，npm 包：${NPM_PACKAGE_NAME}）

用法：
  zvt [--json] <command> [flags]

命令：
  auth login [--gui] [--port 0] [--no-browser] [--timeout 300] [--skip-verify] [--key-stdin]
  auth status                         校验当前登录态与绑定子账号信息
  auth logout                         清理本机系统凭据库中的当前凭据

  agent sessions [--limit 10]         查询当前子账号最近会话摘要
  agent send [--message "..."] [--spec <spec.json>] [--file <path>] [--session-id <id>] [--wait] [--timeout 240]
  agent result --session-id <id> [--turn-id <tid>]
  agent turns --session-id <id> [--limit 10]  按时间倒序查询会话最近轮次历史（只读）

  open-link [--bot-id <id>] [--tab <tab>] [--session-id <id>] [--redirect <path>]
  trial-call --bot-id <id>            按最新 snapshot 自动校验合成音频并直呼绑定手机号
  call-record --call-id <id> [--bot-id <id>] [--wait] [--timeout 120]

  mcp serve                           可选 stdio 本地轻量鉴权 MCP 桥
  doctor                              自检系统凭据库、Node 环境、网络与云端健康状态
  version                             输出 CLI 与协议版本号
  upgrade [--force] [--registry url]  通过 npm 检查并升级至最新 CLI 版本
`);
}

function requireAPIKey(compact) {
  let key;
  try {
    key = keyringGet();
  } catch (err) {
    return { key: '', rc: emitError('KEYRING_UNAVAILABLE', err.message, EXIT_ERROR, compact, '', false) };
  }
  if (!key) {
    return {
      key: '',
      rc: emitError(
        'NOT_LOGGED_IN',
        '本机尚未配置 API Key for Agent',
        EXIT_AUTH_OR_VERSION,
        compact,
        '请执行 zvt auth login --gui 完成配置',
        false,
      ),
    };
  }
  return { key, rc: EXIT_OK };
}

function readAllStdin() {
  return new Promise((resolve) => {
    const chunks = [];
    process.stdin.on('data', (c) => chunks.push(c));
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8').trim()));
    process.stdin.on('error', () => resolve(''));
  });
}

function readSingleLinePrompt(promptText) {
  return new Promise((resolve) => {
    process.stderr.write(promptText);
    const rl = createInterface({ input: process.stdin, terminal: false });
    let resolved = false;
    rl.once('line', (line) => {
      resolved = true;
      rl.close();
      resolve(line.trim());
    });
    rl.once('close', () => {
      if (!resolved) resolve('');
    });
  });
}

async function handleAuth(args, compact) {
  if (args.length === 0) {
    return emitError('USAGE_ERROR', '缺少子命令：login / status / logout', EXIT_USAGE, compact);
  }
  const sub = args[0];

  if (sub === 'login') {
    const parsed = parseFlags(args.slice(1), {
      booleans: ['gui', 'no-browser', 'skip-verify', 'key-stdin'],
      strings: ['port', 'timeout'],
    });
    if (parsed.error) {
      return emitError('USAGE_ERROR', parsed.error, EXIT_USAGE, compact);
    }
    const port = parsed.values.port !== undefined ? Number.parseInt(parsed.values.port, 10) : 0;
    const timeoutSec = parsed.values.timeout !== undefined ? Number.parseInt(parsed.values.timeout, 10) : 300;
    if (Number.isNaN(port) || port < 0 || Number.isNaN(timeoutSec) || timeoutSec <= 0) {
      return emitError('INVALID_ARGUMENT', '--port 或 --timeout 参数必须是有效整数', EXIT_USAGE, compact);
    }
    if (parsed.values.gui) {
      return runGUILogin({
        port,
        noBrowser: parsed.values['no-browser'],
        timeoutSec,
        skipVerify: parsed.values['skip-verify'],
        compact,
      });
    }
    const rawKey = parsed.values['key-stdin']
      ? await readAllStdin()
      : await readSingleLinePrompt('请输入 API Key for Agent（粘贴后回车）：');
    const { exitCode, result } = await verifyAndSaveKey(rawKey, parsed.values['skip-verify']);
    emitJSON(result, compact);
    return exitCode;
  }

  if (sub === 'status') {
    let key;
    try {
      key = keyringGet();
    } catch (err) {
      return emitError('KEYRING_UNAVAILABLE', err.message, EXIT_ERROR, compact);
    }
    if (!key) {
      emitJSON({
        ok: true,
        authenticated: false,
        message: '本机尚未登录，请先执行 zvt auth login --gui',
      }, compact);
      return EXIT_AUTH_OR_VERSION;
    }

    const verifyUrl = `${getAPIBase()}/api/cli/auth/verify`;
    const { status, data: resp, error } = await httpJSON('POST', verifyUrl, {}, key, {}, 15_000);
    if (error) {
      return emitError('CONNECT_FAILED', `校验登录态时连接失败：${error.message}`, EXIT_ERROR, compact, '', true);
    }
    if (status === 426) {
      return emitError(
        'CLI_UPGRADE_REQUIRED',
        '当前 CLI 版本过低，请执行 zvt upgrade',
        EXIT_AUTH_OR_VERSION,
        compact,
        `运行 zvt upgrade（或 npm install -g ${NPM_PACKAGE_NAME}@latest）自动升级`,
        false,
      );
    }
    if (status === 401 || status === 403) {
      const errObj = subMap(resp, 'error');
      emitJSON({
        ok: true,
        authenticated: false,
        key_prefix: maskKey(key),
        message: strOr(errObj.message, '本地密钥已失效或对应子账号已被禁用，请重新执行 zvt auth login --gui'),
      }, compact);
      return EXIT_AUTH_OR_VERSION;
    }

    const out = {
      ok: true,
      authenticated: true,
      key_prefix: strOr(resp?.key_prefix, maskKey(key)),
      user_id: resp?.user_id ?? '',
      user_name: resp?.user_name ?? '',
      tenant_id: resp?.tenant_id ?? '',
      masked_phone: resp?.masked_phone ?? '',
    };
    if (strOr(resp?.request_id)) out.request_id = resp.request_id;
    emitJSON(out, compact);
    return EXIT_OK;
  }

  if (sub === 'logout') {
    const removed = keyringDelete();
    emitJSON({
      ok: true,
      removed,
      message: removed ? '已清理本机凭据' : '本机无已存凭据',
    }, compact);
    return EXIT_OK;
  }

  return emitError('USAGE_ERROR', `未知 auth 子命令：${sub}`, EXIT_USAGE, compact);
}

async function handleAgent(args, compact) {
  if (args.length === 0) {
    return emitError('USAGE_ERROR', '缺少子命令：sessions / send / result / turns', EXIT_USAGE, compact);
  }
  const sub = args[0];

  if (sub === 'sessions') {
    const parsed = parseFlags(args.slice(1), { strings: ['limit'] });
    if (parsed.error) return emitError('USAGE_ERROR', parsed.error, EXIT_USAGE, compact);
    const limit = parsed.values.limit !== undefined ? Number.parseInt(parsed.values.limit, 10) : 10;
    if (Number.isNaN(limit) || limit < 1 || limit > 20) {
      return emitError('INVALID_ARGUMENT', '--limit 必须在 1 到 20 之间', EXIT_USAGE, compact);
    }
    const { key, rc } = requireAPIKey(compact);
    if (rc !== EXIT_OK) return rc;

    const res = await callMCPTool('zvt_agent_sessions', { limit }, key, '', 30_000);
    emitJSON(res.payload, compact);
    return res.exitCode;
  }

  if (sub === 'send') {
    const parsed = parseFlags(args.slice(1), {
      booleans: ['wait'],
      strings: ['message', 'spec', 'session-id', 'idempotency-key', 'timeout', 'poll-interval'],
      multi: ['file'],
      aliases: { m: 'message' },
    });
    if (parsed.error) return emitError('USAGE_ERROR', parsed.error, EXIT_USAGE, compact);

    let message = (parsed.values.message || '').trim();
    if (!message && parsed.positionals.length > 0) {
      message = parsed.positionals.join(' ').trim();
    }

    const timeoutSec = parsed.values.timeout !== undefined ? Number.parseInt(parsed.values.timeout, 10) : 240;
    const pollSec = parsed.values['poll-interval'] !== undefined ? Number.parseFloat(parsed.values['poll-interval']) : 2.5;
    if (Number.isNaN(timeoutSec) || timeoutSec <= 0 || Number.isNaN(pollSec) || pollSec <= 0) {
      return emitError('INVALID_ARGUMENT', '--timeout 与 --poll-interval 必须大于 0', EXIT_USAGE, compact);
    }

    const attachments = [];
    if (parsed.values.spec) {
      let rawSpec;
      try {
        rawSpec = readFileSync(parsed.values.spec, 'utf8');
      } catch (err) {
        return emitError('SPEC_NOT_FOUND', `无法读取需求文件：${err.message}`, EXIT_USAGE, compact);
      }
      let specJson;
      try {
        specJson = JSON.parse(rawSpec);
      } catch (err) {
        return emitError('SPEC_JSON_INVALID', `需求文件不是合法 JSON：${err.message}`, EXIT_USAGE, compact);
      }
      const errs = validateRequirementSpec(specJson);
      if (errs.length > 0) {
        return emitError(
          'SPEC_VALIDATION_FAILED',
          `agent_requirement_spec.json 校验失败（共 ${errs.length} 处问题）`,
          EXIT_USAGE,
          compact,
          '',
          false,
          { details: errs },
        );
      }
      attachments.push({
        name: 'agent_requirement_spec.json',
        mime_type: 'application/json',
        content: rawSpec,
      });
      if (!message) {
        message = '请参照附件中的完整需求，搭建一个可测试的语音 Agent。';
      }
    }

    for (const fp of parsed.values.file) {
      let rawBytes;
      try {
        rawBytes = readFileSync(fp);
      } catch (err) {
        return emitError('FILE_NOT_FOUND', `附件不存在或不可读：${err.message}`, EXIT_USAGE, compact);
      }
      attachments.push({
        name: basename(fp),
        encoding: 'base64',
        content_base64: rawBytes.toString('base64'),
      });
    }

    if (!message) {
      return emitError('INVALID_ARGUMENT', '必须提供需求消息正文或 --spec 需求文件', EXIT_USAGE, compact);
    }

    const { key, rc } = requireAPIKey(compact);
    if (rc !== EXIT_OK) return rc;

    const toolArgs = { message };
    if (parsed.values['session-id']) {
      toolArgs.session_id = parsed.values['session-id'].trim();
    }
    if (attachments.length > 0) {
      toolArgs.attachments = attachments;
    }

    const idempotency = (parsed.values['idempotency-key'] || '').trim() || `zvt-${randomUUID()}`;
    const sendRes = await callMCPTool('zvt_agent_send', toolArgs, key, idempotency, 30_000);
    if (!sendRes.ok || !parsed.values.wait) {
      emitJSON(sendRes.payload, compact);
      return sendRes.exitCode;
    }

    const sid = strOr(sendRes.payload.session_id, parsed.values['session-id'] || '');
    const tid = strOr(sendRes.payload.turn_id, '');
    const deadline = Date.now() + timeoutSec * 1000;

    while (Date.now() < deadline) {
      await sleep(Math.max(500, Math.round(pollSec * 1000)));
      const qArgs = { session_id: sid };
      if (tid) qArgs.turn_id = tid;
      const qRes = await callMCPTool('zvt_agent_result', qArgs, key, '', 30_000);
      if (!qRes.ok) {
        emitJSON(qRes.payload, compact);
        return qRes.exitCode;
      }
      const st = strOr(qRes.payload.status, '');
      if (st === 'succeeded' || st === 'needs_input' || st === 'failed') {
        emitJSON(qRes.payload, compact);
        return EXIT_OK;
      }
      process.stderr.write(`[zvt] 任务执行中（status=${st}, session_id=${sid}, turn_id=${tid}）...\n`);
    }

    return emitError(
      'WAIT_TIMEOUT',
      `等待 ${timeoutSec}s 后任务仍在执行中（session_id=${sid}, turn_id=${tid}）`,
      EXIT_TIMEOUT,
      compact,
      `请使用 zvt agent result --session-id ${sid} --turn-id ${tid} 续查，勿重复提交`,
      true,
    );
  }

  if (sub === 'result') {
    const parsed = parseFlags(args.slice(1), { strings: ['session-id', 'turn-id'] });
    if (parsed.error) return emitError('USAGE_ERROR', parsed.error, EXIT_USAGE, compact);
    const sid = (parsed.values['session-id'] || '').trim();
    if (!sid) {
      return emitError('INVALID_ARGUMENT', '缺少必填参数 --session-id', EXIT_USAGE, compact);
    }
    const { key, rc } = requireAPIKey(compact);
    if (rc !== EXIT_OK) return rc;

    const toolArgs = { session_id: sid };
    if (parsed.values['turn-id']) {
      toolArgs.turn_id = parsed.values['turn-id'].trim();
    }
    const res = await callMCPTool('zvt_agent_result', toolArgs, key, '', 30_000);
    emitJSON(res.payload, compact);
    return res.exitCode;
  }

  if (sub === 'turns') {
    const parsed = parseFlags(args.slice(1), { strings: ['session-id', 'limit'] });
    if (parsed.error) return emitError('USAGE_ERROR', parsed.error, EXIT_USAGE, compact);
    const sid = (parsed.values['session-id'] || '').trim();
    if (!sid) {
      return emitError('INVALID_ARGUMENT', '缺少必填参数 --session-id', EXIT_USAGE, compact);
    }
    const limit = parsed.values.limit !== undefined ? Number.parseInt(parsed.values.limit, 10) : 10;
    if (Number.isNaN(limit) || limit < 1 || limit > 50) {
      return emitError('INVALID_ARGUMENT', '--limit 必须在 1 到 50 之间', EXIT_USAGE, compact);
    }
    const { key, rc } = requireAPIKey(compact);
    if (rc !== EXIT_OK) return rc;

    const res = await callMCPTool('zvt_agent_turns', { session_id: sid, limit }, key, '', 30_000);
    emitJSON(res.payload, compact);
    return res.exitCode;
  }

  return emitError('USAGE_ERROR', `未知 agent 子命令：${sub}`, EXIT_USAGE, compact);
}

async function handleOpenLink(args, compact) {
  const parsed = parseFlags(args, { strings: ['bot-id', 'tab', 'session-id', 'redirect'] });
  if (parsed.error) return emitError('USAGE_ERROR', parsed.error, EXIT_USAGE, compact);

  const { key, rc } = requireAPIKey(compact);
  if (rc !== EXIT_OK) return rc;

  const toolArgs = {};
  if (parsed.values['bot-id']) toolArgs.bot_id = parsed.values['bot-id'].trim();
  if (parsed.values.tab) toolArgs.tab = parsed.values.tab.trim();
  if (parsed.values['session-id']) toolArgs.session_id = parsed.values['session-id'].trim();
  if (parsed.values.redirect) toolArgs.redirect = parsed.values.redirect.trim();

  const res = await callMCPTool('zvt_open_link', toolArgs, key, `link-${randomUUID()}`, 20_000);
  emitJSON(res.payload, compact);
  return res.exitCode;
}

async function handleTrialCall(args, compact) {
  const parsed = parseFlags(args, { strings: ['bot-id'] });
  if (parsed.error) return emitError('USAGE_ERROR', parsed.error, EXIT_USAGE, compact);
  const botId = (parsed.values['bot-id'] || '').trim();
  if (!botId) {
    return emitError('INVALID_ARGUMENT', '缺少必填参数 --bot-id', EXIT_USAGE, compact);
  }

  const { key, rc } = requireAPIKey(compact);
  if (rc !== EXIT_OK) return rc;

  // 体验外呼可能触发未就绪固定话术音频自动合成，单次 HTTP 超时放宽至 90s
  const res = await callMCPTool('zvt_trial_call', { bot_id: botId }, key, `trial-${randomUUID()}`, 90_000);
  emitJSON(res.payload, compact);
  return res.exitCode;
}

async function handleCallRecord(args, compact) {
  const parsed = parseFlags(args, {
    booleans: ['wait'],
    strings: ['call-id', 'bot-id', 'timeout'],
  });
  if (parsed.error) return emitError('USAGE_ERROR', parsed.error, EXIT_USAGE, compact);
  const callId = (parsed.values['call-id'] || '').trim();
  if (!callId) {
    return emitError('INVALID_ARGUMENT', '缺少必填参数 --call-id', EXIT_USAGE, compact);
  }
  const timeoutSec = parsed.values.timeout !== undefined ? Number.parseInt(parsed.values.timeout, 10) : 120;
  if (Number.isNaN(timeoutSec) || timeoutSec <= 0) {
    return emitError('INVALID_ARGUMENT', '--timeout 必须是正整数', EXIT_USAGE, compact);
  }

  const { key, rc } = requireAPIKey(compact);
  if (rc !== EXIT_OK) return rc;

  const toolArgs = { call_id: callId };
  if (parsed.values['bot-id']) {
    toolArgs.bot_id = parsed.values['bot-id'].trim();
  }

  const deadline = Date.now() + timeoutSec * 1000;
  while (true) {
    const res = await callMCPTool('zvt_call_record', toolArgs, key, '', 20_000);
    if (!res.ok || !parsed.values.wait) {
      emitJSON(res.payload, compact);
      return res.exitCode;
    }
    const st = strOr(res.payload.record_status, '');
    if (st === 'ready' || st === 'failed' || st === '') {
      emitJSON(res.payload, compact);
      return EXIT_OK;
    }
    if (Date.now() >= deadline) {
      emitJSON(res.payload, compact);
      return EXIT_TIMEOUT;
    }
    const waitMs = typeof res.payload.retry_after_ms === 'number' && res.payload.retry_after_ms > 500
      ? res.payload.retry_after_ms
      : 3000;
    process.stderr.write(`[zvt] 通话记录状态=${st}，${(waitMs / 1000).toFixed(1)}s 后继续查询...\n`);
    await sleep(waitMs);
  }
}

async function handleDoctor(compact) {
  const checks = [
    {
      name: 'node_runtime',
      ok: true,
      detail: `Node.js ${process.version} (${NPM_PACKAGE_NAME}@${CLI_VERSION})`,
    },
  ];
  let allOK = true;
  let authBlocked = false;

  let key = '';
  try {
    key = keyringGet();
    if (!key) {
      allOK = false;
      authBlocked = true;
      checks.push({
        name: 'keyring',
        ok: true,
        detail: '凭据库可读写，但尚未登录',
        hint: '执行 zvt auth login --gui',
      });
    } else {
      checks.push({
        name: 'keyring',
        ok: true,
        detail: `已读取本机密钥 ${maskKey(key)}`,
      });
    }
  } catch (err) {
    allOK = false;
    checks.push({ name: 'keyring', ok: false, detail: err.message });
  }

  const healthUrl = `${getAPIBase()}/api/cli/health`;
  const { status, data: resp, error } = await httpJSON('GET', healthUrl, null, '', {}, 10_000);
  if (error) {
    allOK = false;
    checks.push({ name: 'cloud_health', ok: false, detail: `无法访问云端：${error.message}` });
  } else if (status === 200) {
    checks.push({
      name: 'cloud_health',
      ok: true,
      detail: `连通正常（min_cli_version=${strOr(resp?.min_cli_version, '-')}, latest_version=${strOr(resp?.latest_version, '-')}）`,
    });
  } else {
    allOK = false;
    checks.push({ name: 'cloud_health', ok: false, detail: `云端健康接口返回 HTTP ${status}` });
  }

  if (key) {
    const verifyUrl = `${getAPIBase()}/api/cli/auth/verify`;
    const { status: vStatus, data: vResp, error: vErr } = await httpJSON('POST', verifyUrl, {}, key, {}, 10_000);
    if (vErr) {
      allOK = false;
      checks.push({ name: 'auth_verify', ok: false, detail: `在线校验连接失败：${vErr.message}` });
    } else if (vStatus === 200) {
      checks.push({
        name: 'auth_verify',
        ok: true,
        detail: `已登录：${strOr(vResp?.user_name, '-')}（${strOr(vResp?.masked_phone, '-')}）`,
      });

      const initReq = {
        jsonrpc: '2.0',
        id: randomUUID(),
        method: 'initialize',
        params: { protocolVersion: PROTOCOL_VERSION },
      };
      const { status: mStatus, data: mResp, error: mErr } = await httpJSON('POST', getEndpoint(), initReq, key, {}, 10_000);
      if (mErr) {
        allOK = false;
        checks.push({ name: 'mcp_endpoint', ok: false, detail: `无法连接 MCP 端点：${mErr.message}` });
      } else if (mStatus === 200 && mResp?.result?.serverInfo?.name === 'zhivita-voice-agent-mcp') {
        checks.push({
          name: 'mcp_endpoint',
          ok: true,
          detail: `MCP 网关正常（${mResp.result.serverInfo.name}@${strOr(mResp.result.serverInfo.version, '-')}）`,
        });
      } else {
        allOK = false;
        const rawMsg = strOr(mResp?.error?.message, strOr(mResp?.raw, strOr(mResp?.result?.serverInfo?.name, '')));
        checks.push({
          name: 'mcp_endpoint',
          ok: false,
          detail: `MCP 端点异常（HTTP ${mStatus}${rawMsg ? `：${rawMsg}` : ''}），请确认 ${getEndpoint()} 指向正确的 ZhiVita Voice Agent 云端 MCP 网关`,
        });
      }
    } else if (vStatus === 426 || vStatus === 401 || vStatus === 403) {
      allOK = false;
      authBlocked = true;
      checks.push({ name: 'auth_verify', ok: false, detail: `鉴权或版本未通过（HTTP ${vStatus}）` });
    } else {
      allOK = false;
      checks.push({ name: 'auth_verify', ok: false, detail: `在线校验未通过（HTTP ${vStatus}）` });
    }
  }

  emitJSON({
    ok: allOK,
    cli_version: CLI_VERSION,
    npm_package: NPM_PACKAGE_NAME,
    node_version: process.version,
    platform: platformLabel(),
    endpoint: getEndpoint(),
    checks,
  }, compact);

  if (allOK) return EXIT_OK;
  if (authBlocked) return EXIT_AUTH_OR_VERSION;
  return EXIT_ERROR;
}

function handleVersion(compact) {
  emitJSON({
    ok: true,
    name: 'zvt',
    alias: 'zhivita',
    npm_package: NPM_PACKAGE_NAME,
    cli_version: CLI_VERSION,
    protocol_version: PROTOCOL_VERSION,
    node_version: process.version,
    platform: platformLabel(),
    endpoint: getEndpoint(),
  }, compact);
  return EXIT_OK;
}

export async function runCli(rawArgv) {
  let forceJSON = false;
  const filtered = [];
  for (const arg of rawArgv) {
    if (arg === '--json') {
      forceJSON = true;
      continue;
    }
    filtered.push(arg);
  }
  const compact = forceJSON || !isTTY();

  if (filtered.length === 0 || filtered[0] === '-h' || filtered[0] === '--help' || filtered[0] === 'help') {
    printUsage();
    return EXIT_OK;
  }

  const cmd = filtered[0];
  const rest = filtered.slice(1);

  switch (cmd) {
    case 'auth':
      return handleAuth(rest, compact);
    case 'agent':
      return handleAgent(rest, compact);
    case 'open-link':
      return handleOpenLink(rest, compact);
    case 'trial-call':
      return handleTrialCall(rest, compact);
    case 'call-record':
      return handleCallRecord(rest, compact);
    case 'mcp':
      if (rest.length === 0 || rest[0] !== 'serve') {
        return emitError('USAGE_ERROR', '仅支持子命令：zvt mcp serve（本期不提供 mcp install）', EXIT_USAGE, compact);
      }
      return runMCPStdioBridge();
    case 'doctor':
      return handleDoctor(compact);
    case 'version':
      return handleVersion(compact);
    case 'upgrade': {
      const parsed = parseFlags(rest, { booleans: ['force'], strings: ['registry'] });
      if (parsed.error) return emitError('USAGE_ERROR', parsed.error, EXIT_USAGE, compact);
      return cmdUpgrade(parsed.values.force, parsed.values.registry, compact);
    }
    default:
      return emitError(
        'UNKNOWN_COMMAND',
        `未知命令：${cmd}（运行 zvt --help 查看帮助）`,
        EXIT_USAGE,
        compact,
      );
  }
}
