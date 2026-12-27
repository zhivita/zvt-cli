import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

const KEYCHAIN_SERVICE = 'zhivita-zvt-cli';
const KEYCHAIN_ACCOUNT = 'api-key-for-agent';

export class KeyringUnavailableError extends Error {
  constructor(detail) {
    super(`system keyring unavailable: ${detail}`);
    this.name = 'KeyringUnavailableError';
  }
}

export function maskKey(key) {
  if (!key || key.length <= 10) return '***';
  return `${key.slice(0, 10)}••••••`;
}

function windowsDpapiPath() {
  const base = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
  return join(base, 'ZhiVita', 'cred.dpapi');
}

function hasCommand(cmd) {
  const checker = process.platform === 'win32' ? 'where' : 'which';
  const res = spawnSync(checker, [cmd], { stdio: 'ignore' });
  return res.status === 0;
}

/**
 * 从操作系统原生凭据库安全读取 API Key for Agent（严禁回退明文文件）。
 * 仅在 CI / 自动化调试显式注入 ZVT_API_KEY 时允许环境变量覆盖。
 */
export function keyringGet() {
  const envKey = (process.env.ZVT_API_KEY || '').trim();
  if (envKey) {
    return envKey;
  }

  if (process.platform === 'darwin') {
    const res = spawnSync(
      'security',
      ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', KEYCHAIN_ACCOUNT, '-w'],
      { encoding: 'utf8' },
    );
    if (res.status === 0) {
      return (res.stdout || '').trim();
    }
    // Exit code 44 = errSecItemNotFound
    if (res.status === 44) {
      return '';
    }
    throw new KeyringUnavailableError(`macOS Keychain 读取失败（${(res.stderr || '').trim() || `exit ${res.status}`}）`);
  }

  if (process.platform === 'win32') {
    const dpapiFile = windowsDpapiPath();
    if (!existsSync(dpapiFile)) {
      return '';
    }
    const psScript = [
      'Add-Type -AssemblyName System.Security;',
      '$p = $env:ZVT_DPAPI_PATH;',
      'if (-not (Test-Path -LiteralPath $p)) { exit 0 }',
      '$enc = [System.IO.File]::ReadAllBytes($p);',
      '$raw = [System.Security.Cryptography.ProtectedData]::Unprotect($enc, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser);',
      '[Console]::Out.Write([System.Text.Encoding]::UTF8.GetString($raw));',
    ].join(' ');
    const res = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', psScript],
      {
        encoding: 'utf8',
        windowsHide: true,
        env: { ...process.env, ZVT_DPAPI_PATH: dpapiFile },
      },
    );
    if (res.status !== 0) {
      throw new KeyringUnavailableError(`Windows DPAPI 解密失败（${(res.stderr || '').trim() || `exit ${res.status}`}）`);
    }
    return (res.stdout || '').trim();
  }

  if (process.platform === 'linux') {
    if (!hasCommand('secret-tool')) {
      throw new KeyringUnavailableError('未检测到 Linux Secret Service（缺少 secret-tool），禁止回退明文文件');
    }
    const res = spawnSync(
      'secret-tool',
      ['lookup', 'service', KEYCHAIN_SERVICE, 'account', KEYCHAIN_ACCOUNT],
      { encoding: 'utf8' },
    );
    if (res.status !== 0) {
      return '';
    }
    return (res.stdout || '').trim();
  }

  throw new KeyringUnavailableError(`不支持的操作系统 ${process.platform}`);
}

/**
 * 将 API Key for Agent 写入操作系统原生凭据库（通过 stdin 传递密钥，绝不出现在进程参数或明文磁盘中）。
 */
export function keyringSet(rawKey) {
  const apiKey = (rawKey || '').trim();
  if (!apiKey) {
    throw new Error('API Key 不能为空');
  }

  if (process.platform === 'darwin') {
    try {
      execFileSync(
        'security',
        ['add-generic-password', '-s', KEYCHAIN_SERVICE, '-a', KEYCHAIN_ACCOUNT, '-w', apiKey, '-U'],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      );
      return;
    } catch (err) {
      const stderr = err?.stderr ? String(err.stderr).trim() : err.message;
      throw new KeyringUnavailableError(`macOS Keychain 写入失败（${stderr}）`);
    }
  }

  if (process.platform === 'win32') {
    const dpapiFile = windowsDpapiPath();
    mkdirSync(dirname(dpapiFile), { recursive: true, mode: 0o700 });
    const psScript = [
      'Add-Type -AssemblyName System.Security;',
      '$secret = [Console]::In.ReadToEnd().Trim();',
      '$bytes = [System.Text.Encoding]::UTF8.GetBytes($secret);',
      '$enc = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser);',
      '[System.IO.File]::WriteAllBytes($env:ZVT_DPAPI_PATH, $enc);',
    ].join(' ');
    const res = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', psScript],
      {
        input: apiKey,
        encoding: 'utf8',
        windowsHide: true,
        env: { ...process.env, ZVT_DPAPI_PATH: dpapiFile },
      },
    );
    if (res.status !== 0) {
      throw new KeyringUnavailableError(`Windows DPAPI 加密写入失败（${(res.stderr || '').trim() || `exit ${res.status}`}）`);
    }
    return;
  }

  if (process.platform === 'linux') {
    if (!hasCommand('secret-tool')) {
      throw new KeyringUnavailableError('未检测到 Linux Secret Service（缺少 secret-tool），禁止回退明文文件');
    }
    const res = spawnSync(
      'secret-tool',
      ['store', '--label=ZhiVita zvt CLI', 'service', KEYCHAIN_SERVICE, 'account', KEYCHAIN_ACCOUNT],
      { input: apiKey, encoding: 'utf8' },
    );
    if (res.status !== 0) {
      throw new KeyringUnavailableError(`Linux Secret Service 写入失败（${(res.stderr || '').trim() || `exit ${res.status}`}）`);
    }
    return;
  }

  throw new KeyringUnavailableError(`不支持的操作系统 ${process.platform}`);
}

export function keyringDelete() {
  if (process.platform === 'darwin') {
    const res = spawnSync(
      'security',
      ['delete-generic-password', '-s', KEYCHAIN_SERVICE, '-a', KEYCHAIN_ACCOUNT],
      { stdio: 'ignore' },
    );
    return res.status === 0;
  }
  if (process.platform === 'win32') {
    const dpapiFile = windowsDpapiPath();
    if (existsSync(dpapiFile)) {
      try {
        rmSync(dpapiFile, { force: true });
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }
  if (process.platform === 'linux') {
    if (!hasCommand('secret-tool')) return false;
    const res = spawnSync(
      'secret-tool',
      ['clear', 'service', KEYCHAIN_SERVICE, 'account', KEYCHAIN_ACCOUNT],
      { stdio: 'ignore' },
    );
    return res.status === 0;
  }
  return false;
}
