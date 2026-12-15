import { beforeEach, describe, expect, it } from 'vitest';

import { getI18n, getI18nLocale, registerServerI18nReader, setClientI18n } from '../i18n-store';
import type * as I18nStore from '../i18n-store';

describe('i18n-store', () => {
  beforeEach(() => {
    registerServerI18nReader(() => null);
    setClientI18n(null);
  });

  it('shares client i18n state across duplicated module instances', async () => {
    const copy = await importStoreCopy('client');

    setClientI18n({
      locale: 'zh',
      messages: { nav: { home: '首页' } },
    });

    expect(copy.getI18n('nav.home')).toBe('首页');
    expect(copy.getI18nLocale()).toBe('zh');

    copy.setClientI18n({
      locale: 'en',
      messages: { nav: { home: 'Home' } },
    });

    expect(getI18n('nav.home')).toBe('Home');
    expect(getI18nLocale()).toBe('en');
  });

  it('shares server reader across duplicated module instances', async () => {
    const copy = await importStoreCopy('server');

    copy.registerServerI18nReader(() => ({
      locale: 'fr',
      messages: { nav: { home: 'Accueil' } },
    }));

    expect(getI18n('nav.home')).toBe('Accueil');
    expect(getI18nLocale()).toBe('fr');
  });

  it('bounds the shared translation path cache for dynamic keys', () => {
    const { keyPathCache } = (
      globalThis as typeof globalThis & {
        __ISR_ENGINE_I18N_RUNTIME_STATE__: { keyPathCache: Map<string, string[]> };
      }
    ).__ISR_ENGINE_I18N_RUNTIME_STATE__;
    setClientI18n({ locale: 'en', messages: { title: 'Home' } });
    for (let i = 0; i < 8200; i++) getI18n('dynamic.' + i);
    getI18n('x'.repeat(10000));
    expect(keyPathCache.size).toBeLessThanOrEqual(4096);
    expect(keyPathCache.has('x'.repeat(10000))).toBe(false);
    expect(getI18n('title')).toBe('Home');
  });
});

async function importStoreCopy(name: string): Promise<typeof I18nStore> {
  const modulePath = `../i18n-store?copy=${name}`;
  return (await import(/* @vite-ignore */ modulePath)) as typeof I18nStore;
}
