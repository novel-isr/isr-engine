import { createCachedFetcher } from './createCachedFetcher';
import { registerContentInvalidator } from './contentRevalidation';
import type { LanguageCatalogEntry } from '../../types';
import { markUncacheable } from '../../context/CacheTagContext';
import {
  type SiteRuntimeConfig,
  CONTENT_INVALIDATOR,
  MARK_METADATA_DEGRADED,
  type SiteRuntimeContext,
  type CreateAdminIntlLoaderOptions,
  type IntlConfig,
} from './siteHookContracts';
import {
  fetchMetadataJson,
  resolveAdminUrl,
  resolveRuntimeServices,
  isRecord,
} from './siteMetadata';

export function createAdminIntlLoader(
  options: CreateAdminIntlLoaderOptions = {}
): NonNullable<IntlConfig['load']> {
  const endpoint = options.endpoint ?? '/api/i18n/{locale}/manifest';
  const fallbackMessages = options.fallbackMessages ?? {};
  const defaultLocale = options.defaultLocale;
  const supportedLocales = options.locales ?? Object.keys(fallbackMessages);

  return async (locale, ctx) => {
    const normalizedLocale =
      supportedLocales.length && defaultLocale
        ? (matchConfiguredLocale(locale, supportedLocales) ?? defaultLocale)
        : locale;
    const remoteUrl = resolveAdminUrl(endpoint, { locale: normalizedLocale }, ctx);
    const markDegraded = ctx[MARK_METADATA_DEGRADED];
    const remoteMessages = remoteUrl
      ? extractIntlMessagesOrNull(
          await fetchMetadataJson(remoteUrl, options.timeoutMs, markDegraded),
          options.endpoint ? markDegraded : undefined
        )
      : null;
    const localMessages =
      fallbackMessages[normalizedLocale] ??
      (defaultLocale ? fallbackMessages[defaultLocale] : undefined) ??
      {};
    const messages = remoteMessages ?? normalizeMessages(localMessages);

    return {
      locale: normalizedLocale,
      messages,
      direction: rtlOf(normalizedLocale),
      source: remoteMessages
        ? (options.remoteSource ?? 'remote')
        : (options.fallbackSource ?? 'local-fallback'),
    };
  };
}

export function rtlOf(locale: string): 'ltr' | 'rtl' {
  return /^(ar|he|fa|ur)/.test(locale) ? 'rtl' : 'ltr';
}

export function matchConfiguredLocale(
  value: string,
  supportedLocales: readonly string[]
): string | undefined {
  const lower = value.toLowerCase();
  const exact = supportedLocales.find(locale => locale.toLowerCase() === lower);
  if (exact) return exact;
  const prefix = lower.split('-')[0];
  return supportedLocales.find(locale => locale.toLowerCase().split('-')[0] === prefix);
}

export function extractIntlMessagesOrNull(
  data: unknown,
  markDegraded?: () => void
): Record<string, unknown> | null {
  const body = isRecord(data) ? data : {};
  const dataValue = body.data;
  const candidate =
    body.strings ??
    body.messages ??
    (isRecord(dataValue) && 'strings' in dataValue ? dataValue.strings : dataValue);
  if (body.status !== false && isUsableDictionary(candidate)) return normalizeMessages(candidate);
  markDegraded?.();
  return null;
}

export function isUsableDictionary(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && Object.values(value).some(hasMessageValue);
}

function hasMessageValue(value: unknown): boolean {
  if (typeof value === 'string') return value.trim().length > 0;
  if (typeof value === 'boolean' || typeof value === 'number') return true;
  return !!value && typeof value === 'object' && Object.values(value).some(hasMessageValue);
}

function displayLanguageName(locale: string): string {
  try {
    return (
      new Intl.DisplayNames([locale], { type: 'language', fallback: 'none' }).of(locale) ?? locale
    );
  } catch (error) {
    if (error instanceof RangeError) return locale;
    throw error;
  }
}

export function createLanguageCatalog(runtime: SiteRuntimeConfig, locales: readonly string[] = []) {
  const defaults = locales.map(locale => ({ locale, name: displayLanguageName(locale) }));
  const config = runtime.i18n?.catalog;
  if (!config || !locales.length) return async () => defaults;

  const ctx: SiteRuntimeContext = { runtime, services: resolveRuntimeServices(runtime) };
  const url = resolveAdminUrl(config.endpoint, {}, ctx);
  const load = createCachedFetcher<void, readonly LanguageCatalogEntry[]>({
    key: () => 'language-catalog',
    ttl: config.ttl ?? runtime.i18n?.ttl,
    onDegraded: markUncacheable,
    fallback: () => defaults,
    fetch: async () => {
      const json = url ? await fetchMetadataJson(url, runtime.i18n?.timeoutMs) : null;
      const entries: unknown = isRecord(json) ? json.data : json;
      if (!Array.isArray(entries)) throw new TypeError('Invalid language catalog response');

      const names = new Map<string, string>();
      for (const entry of entries as unknown[]) {
        if (
          !isRecord(entry) ||
          typeof entry.locale !== 'string' ||
          typeof entry.name !== 'string'
        ) {
          throw new TypeError('Invalid language catalog entry');
        }
        const name = entry.name.trim();
        if (name) names.set(entry.locale.toLowerCase(), name);
      }
      return defaults.map(({ locale, name }) => ({
        locale,
        name: names.get(locale.toLowerCase()) ?? name,
      }));
    },
  });
  const invalidate: Parameters<typeof registerContentInvalidator>[0] = scopes => {
    if (scopes.allPageMetadata || scopes.locales.length) load.invalidate();
  };
  Object.defineProperty(load, CONTENT_INVALIDATOR, { value: invalidate });
  registerContentInvalidator(invalidate, { weak: true });
  return load;
}

function normalizeMessages(messages: Record<string, unknown>): Record<string, unknown> {
  if (isFlatRecord(messages)) {
    return expandDottedRecord(messages);
  }
  return messages;
}

function isFlatRecord(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  return Object.keys(value as Record<string, unknown>).some(key => key.includes('.'));
}

function expandDottedRecord(flat: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(flat)) {
    const parts = key.split('.');
    let cur = out;
    parts.forEach((part, index) => {
      if (index === parts.length - 1) {
        cur[part] = value;
        return;
      }
      const next = cur[part];
      if (!next || typeof next !== 'object') cur[part] = {};
      cur = cur[part] as Record<string, unknown>;
    });
  }
  return out;
}
