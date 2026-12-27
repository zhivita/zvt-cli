import { readFileSync } from 'node:fs';

const pkgUrl = new URL('../package.json', import.meta.url);
const pkg = JSON.parse(readFileSync(pkgUrl, 'utf8'));

export const CLI_VERSION = pkg.version || '1.0.0';
export const NPM_PACKAGE_NAME = pkg.name || '@zhivita/cli';
export const PROTOCOL_VERSION = '2025-11-25';
export const DEFAULT_ENDPOINT = 'https://voiceagent.zhivita.com/mcp';

export const EXIT_OK = 0;
export const EXIT_ERROR = 1;
export const EXIT_USAGE = 2;
export const EXIT_AUTH_OR_VERSION = 3;
export const EXIT_RESOURCE_OR_LIMIT = 4;
export const EXIT_TIMEOUT = 124;

const AUTH_OR_VERSION_CODES = new Set([
  'UNAUTHORIZED',
  'INVALID_API_KEY',
  'ACCESS_DENIED',
  'CLI_UPGRADE_REQUIRED',
  'NOT_LOGGED_IN',
]);

const USAGE_ERROR_CODES = new Set([
  'INVALID_ARGUMENT',
  'INVALID_REDIRECT',
  'SPEC_VALIDATION_FAILED',
  'USAGE_ERROR',
  'UNKNOWN_COMMAND',
]);

const RESOURCE_OR_LIMIT_CODES = new Set([
  'SESSION_NOT_FOUND',
  'SESSION_CLOSED',
  'SESSION_ARCHIVED',
  'SESSION_BUSY',
  'TURN_NOT_FOUND',
  'BOT_NOT_FOUND',
  'CALL_RECORD_NOT_FOUND',
  'IDEMPOTENCY_CONFLICT',
  'PHONE_DAILY_LIMIT_EXCEEDED',
  'TENANT_DAILY_LIMIT_EXCEEDED',
  'LINE_BUSY',
  'CLI_CHANNEL_BUSY',
  'RATE_LIMITED',
  'PHONE_BLACKLISTED',
]);

const TIMEOUT_CODES = new Set([
  'AUDIO_SYNTHESIS_TIMEOUT',
  'TIMEOUT',
  'WAIT_TIMEOUT',
  'GUI_LOGIN_TIMEOUT',
]);

export function mapErrorExitCode(code) {
  if (AUTH_OR_VERSION_CODES.has(code)) return EXIT_AUTH_OR_VERSION;
  if (USAGE_ERROR_CODES.has(code)) return EXIT_USAGE;
  if (RESOURCE_OR_LIMIT_CODES.has(code)) return EXIT_RESOURCE_OR_LIMIT;
  if (TIMEOUT_CODES.has(code)) return EXIT_TIMEOUT;
  return EXIT_ERROR;
}
