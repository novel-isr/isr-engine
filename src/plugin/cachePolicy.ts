import type { IncomingMessage } from 'node:http';
import { getCookieHeader, parseCookieHeader } from '@/utils/cookie';
import { ANON_COOKIE_NAME } from '@/context/createServerRequestContext';
import { parseLocale, type I18nConfig } from '@/runtime/i18n';
import {
  isSupportedLocalePreference,
  LOCALE_PREFERENCE_COOKIE_NAME,
} from '@/runtime/localePreference';

export function hasSetCookie(headers: Record<string, string | number | string[]>): boolean {
  const sc = headers['set-cookie'] ?? headers['Set-Cookie'];
  if (!sc) return false;
  if (Array.isArray(sc)) return sc.length > 0;
  return String(sc).length > 0;
}

/**
 * 从已捕获的响应 headers 里**就地**剥掉 bootstrap anon Set-Cookie。
 *
 * 只剥 `anon=...` 那一条；其余 Set-Cookie（业务真正的 session / CSRF token）原样保留，
 * 后续 hasSetCookie 检查会照常把整个响应拒之于缓存外。
 *
 * 实现细节：
 *   - Set-Cookie 在 Node http 里可能是 string 或 string[]，要兼容两种形态
 *   - 大小写两个 key（'set-cookie' / 'Set-Cookie'）都要处理
 *   - 剥完只剩一条时降级为 string；剥光后整个 key 删掉
 */
export function stripBootstrapAnonCookie(
  headers: Record<string, string | number | string[]>
): void {
  const anonPrefix = `${ANON_COOKIE_NAME}=`;
  const isAnonCookie = (raw: string): boolean => raw.startsWith(anonPrefix);

  for (const key of ['set-cookie', 'Set-Cookie']) {
    const raw = headers[key];
    if (raw === undefined) continue;

    if (Array.isArray(raw)) {
      const kept = raw.filter(v => !isAnonCookie(String(v)));
      if (kept.length === 0) delete headers[key];
      else if (kept.length === 1) headers[key] = kept[0];
      else headers[key] = kept;
    } else if (typeof raw === 'string' && isAnonCookie(raw)) {
      delete headers[key];
    }
  }
}

/** Split directive lists only outside quoted strings (RFC 9111 section 5.2). */
export function parseCacheDirectives(
  header: string | string[] | undefined
): Map<string, (string | undefined)[]> {
  const directives = new Map<string, (string | undefined)[]>();
  const input = Array.isArray(header) ? header.join(',') : header || '';
  let start = 0;
  let quoted = false;
  let escaped = false;
  for (let i = 0; i <= input.length; i++) {
    const char = input[i];
    // EOF must flush even an unterminated quoted value ending in an escape.
    if (i < input.length) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (quoted && char === '\\') {
        escaped = true;
        continue;
      }
      if (char === '"') quoted = !quoted;
    }
    if (i !== input.length && (char !== ',' || quoted)) continue;
    const part = input.slice(start, i).trim();
    start = i + 1;
    const match = part.match(/^([!#$%&'*+.^_`|~0-9a-z-]+)(?:\s*=\s*(.*))?$/i);
    if (!match) continue;
    const name = match[1].toLowerCase();
    let value = match[2];
    if (value?.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1).replace(/\\(.)/g, '$1');
    }
    const values = directives.get(name) || [];
    values.push(value);
    directives.set(name, values);
  }
  return directives;
}

export function hasPrivateRequest(
  req: IncomingMessage,
  variantCookieName: string,
  i18n: I18nConfig | undefined,
  logicalPath: string
): boolean {
  if (req.headers.authorization || req.headers.range) return true;
  const cookies = parseCookieHeader(getCookieHeader(req));
  const ignoreLocalePreference =
    i18n &&
    isSupportedLocalePreference(cookies[LOCALE_PREFERENCE_COOKIE_NAME], i18n) &&
    parseLocale(logicalPath, i18n).hasPrefix &&
    // The request adapter normalizes dot segments and backslashes before rendering.
    URL.parse(`http://localhost${logicalPath}`)?.pathname === logicalPath;
  return Object.keys(cookies).some(
    name =>
      name !== ANON_COOKIE_NAME &&
      name !== variantCookieName &&
      !(name === LOCALE_PREFERENCE_COOKIE_NAME && ignoreLocalePreference)
  );
}

export function hasPrivateResponse(headers: Record<string, string | number | string[]>): boolean {
  const control = String(headers['cache-control'] || '').toLowerCase();
  if (/(?:^|,)\s*(?:private|no-store|no-cache)(?:\s*(?:=|,|$))/.test(control)) return true;
  if (/(?:^|,)\s*(?:s-maxage|max-age)\s*=\s*"?0"?(?:\s*(?:,|$))/.test(control)) return true;
  const vary = String(headers.vary || '')
    .toLowerCase()
    .split(',')
    .map(v => v.trim())
    .filter(Boolean);
  return vary.some(name => name !== 'accept-encoding');
}
