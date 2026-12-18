import { expect, it } from 'vitest';
import { decodeFlightIntl, encodeFlightIntl } from '../flight-intl';

const text = '$1 中文🌏 </script> "\n'.repeat(150);
const messages = Object.freeze({ nav: Object.freeze({ home: text }) });

it('round trips immutable translations without caching locale or per-request fields', () => {
  const initial = { locale: 'zh', messages, source: 'cms' };
  const payload = encodeFlightIntl(initial);
  expect(typeof payload.messages).toBe('string');
  expect(decodeFlightIntl(payload)).toEqual(initial);
  expect(decodeFlightIntl(encodeFlightIntl({ locale: 'ja', messages }))).toEqual({
    locale: 'ja',
    messages,
  });
  const updated = { ...initial, messages: Object.freeze({ home: text + '!' }) };
  expect(decodeFlightIntl(encodeFlightIntl(updated))).toEqual(updated);
  expect(decodeFlightIntl(initial)).toBe(initial);
  expect(decodeFlightIntl(null)).toBeNull();
  expect(decodeFlightIntl(undefined)).toBeUndefined();
});

it('keeps small, mutable, cyclic, aliased or non-plain dictionaries on native Flight', () => {
  const branch = messages.nav;
  const cyclic: Record<string, unknown> = { text };
  cyclic.self = cyclic;
  const getter = Object.freeze({
    text,
    get title(): string {
      throw Error('getter called');
    },
  });
  for (const dict of [
    { text },
    Object.freeze({ a: 'ok' }),
    Object.freeze({ nav: { text } }),
    Object.freeze(cyclic),
    Object.freeze({ branch, duplicate: branch }),
    Object.freeze({ text, date: new Date() }),
    getter,
    Object.freeze({ text, missing: undefined }),
    Object.freeze({ text, ['__proto__']: 'x' }),
  ]) {
    const intl = { locale: 'zh', messages: dict };
    expect(encodeFlightIntl(intl)).toBe(intl);
  }
});

it('snapshots translations once at load time without freezing caller-owned data', async () => {
  const { defineSiteHooks, defineAdminSiteHooks } = await import('../defineSiteHooks');
  const original = { nav: { home: text } };
  const request = new Request('https://example.com/en');
  const hooks = defineSiteHooks({
    intl: { compactFlight: true, load: async locale => ({ locale, messages: original }) },
  });
  const first = await hooks.loadIntl(request);
  original.nav.home = 'new';
  expect(first!.messages).toEqual(messages);
  expect((await hooks.loadIntl(request))!.messages).toBe(first!.messages);
  expect(typeof encodeFlightIntl(first!).messages).toBe('string');
  const admin = defineAdminSiteHooks({
    i18n: { compactFlight: true, fallbackLocal: { en: { 'nav.home': text } } },
  });
  const loaded = await admin.loadIntl(request);
  expect(admin.intl?.compactFlight).toBe(true);
  expect(typeof encodeFlightIntl(loaded!).messages).toBe('string');
  expect(loaded!.messages).toEqual(messages);
  const normal = defineSiteHooks({
    intl: { load: async locale => ({ locale, messages: original }) },
  });
  expect((await normal.loadIntl(request))!.messages).toBe(original);
});

it('reuses only the matching compact server dictionary and keeps metadata request-local', async () => {
  const { flightSnapshot } = await import('../flight-intl');
  const source = { locale: 'ja', messages };
  const wire = encodeFlightIntl(source);
  const snapshot = flightSnapshot(source, wire);
  expect(snapshot).toBeDefined();
  expect(decodeFlightIntl(wire, snapshot)?.messages).toBe(messages);
  const next = { locale: 'fr', messages: Object.freeze({ updated: text }) };
  const updated = encodeFlightIntl(next);
  expect(flightSnapshot(next, wire)).toBeUndefined();
  expect(decodeFlightIntl(updated, snapshot)).toEqual(next);
  expect(decodeFlightIntl(wire)).toEqual(source);
});
