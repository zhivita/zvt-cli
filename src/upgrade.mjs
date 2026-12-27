import { spawnSync } from 'node:child_process';
import { arch as osArch, platform as osPlatform } from 'node:os';
import { CLI_VERSION, EXIT_ERROR, EXIT_OK, NPM_PACKAGE_NAME } from './constants.mjs';
import { emitError, emitJSON, getAPIBase, httpJSON, strOr } from './client.mjs';

function compareSemver(a, b) {
  const clean = (v) => String(v || '').trim().replace(/^[vV]/, '').split('+')[0].split('-')[0];
  const pa = clean(a).split('.').map((n) => Number.parseInt(n, 10) || 0);
  const pb = clean(b).split('.').map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i += 1) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da !== db) return da > db ? 1 : -1;
  }
  return 0;
}

function normalizedPlatform() {
  const p = osPlatform();
  if (p === 'win32') return 'windows';
  return p;
}

function normalizedArch() {
  const a = osArch();
  if (a === 'x64') return 'amd64';
  return a;
}

/**
 * 通过云端 /api/cli/release/latest（或 npm registry 兜底）查询最新版本并执行 npm 全局无感升级。
 */
export async function cmdUpgrade(force, customRegistry, compact) {
  const releaseUrl = `${getAPIBase()}/api/cli/release/latest?os=${normalizedPlatform()}&arch=${normalizedArch()}`;
  const { status, data: meta } = await httpJSON('GET', releaseUrl, null, '', {}, 12_000);

  let latestVersion = '';
  let npmPackage = (process.env.ZVT_NPM_PACKAGE || '').trim() || NPM_PACKAGE_NAME;
  const registry = (customRegistry || process.env.ZVT_NPM_REGISTRY || '').trim();

  if (status === 200 && meta && typeof meta === 'object') {
    latestVersion = strOr(meta.latest_version, strOr(meta.version, ''));
    if (strOr(meta.npm_package)) {
      npmPackage = meta.npm_package.trim();
    }
  }

  // 若云端不可达或未返回版本号，则回退直接向 npm registry 查询最新版本号
  if (!latestVersion) {
    const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const viewArgs = ['view', npmPackage, 'version'];
    if (registry) {
      viewArgs.push('--registry', registry);
    }
    const viewRes = spawnSync(npmCmd, viewArgs, {
      encoding: 'utf8',
      shell: process.platform === 'win32',
    });
    if (viewRes.status === 0 && (viewRes.stdout || '').trim()) {
      latestVersion = viewRes.stdout.trim();
    }
  }

  if (!latestVersion) {
    return emitError(
      'UPGRADE_CHECK_FAILED',
      '无法从云端或 npm 仓库获取最新版本信息，请检查网络连接',
      EXIT_ERROR,
      compact,
      `也可手动执行：npm install -g ${npmPackage}@latest`,
      true,
    );
  }

  if (!force && compareSemver(CLI_VERSION, latestVersion) >= 0) {
    emitJSON({
      ok: true,
      upgraded: false,
      cli_version: CLI_VERSION,
      latest_version: latestVersion,
      npm_package: npmPackage,
      message: '当前已是最新版本',
    }, compact);
    return EXIT_OK;
  }

  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const targetSpec = `${npmPackage}@${latestVersion}`;
  const installArgs = ['install', '-g', targetSpec];
  if (registry) {
    installArgs.push('--registry', registry);
  }

  const res = spawnSync(npmCmd, installArgs, {
    encoding: 'utf8',
    shell: process.platform === 'win32',
  });
  if (res.status !== 0) {
    const errDetail = (res.stderr || res.stdout || '').trim() || `npm exit ${res.status}`;
    return emitError(
      'NPM_UPGRADE_FAILED',
      `执行 npm 全局升级失败：${errDetail}`,
      EXIT_ERROR,
      compact,
      `请在终端手动执行：npm install -g ${targetSpec}`,
      true,
    );
  }

  emitJSON({
    ok: true,
    upgraded: true,
    install_method: 'npm',
    npm_package: npmPackage,
    from_version: CLI_VERSION,
    to_version: latestVersion,
  }, compact);
  return EXIT_OK;
}
