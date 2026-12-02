import { describe, expect, it, vi } from 'vitest';
import { readServerActionForm } from '../serverActionForm';

describe('server action form requests', () => {
  it('rejects an unsupported media type before attempting to read the body', async () => {
    const request = new Request('https://example.test/feedback', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    const parse = vi.spyOn(request, 'formData');
    expect(await readServerActionForm(request)).toMatchObject({ status: 415 });
    expect(parse).not.toHaveBeenCalled();
  });

  it('reports malformed form encoding as a client error', async () => {
    const request = new Request('https://example.test/feedback', {
      method: 'POST',
      headers: { 'content-type': 'multipart/form-data' },
      body: '',
    });
    expect(await readServerActionForm(request)).toMatchObject({ status: 400 });
  });

  it('reads ordinary URL-encoded and multipart forms', async () => {
    const multipart = new FormData();
    multipart.set('feedback', 'Hello');
    for (const body of [new URLSearchParams({ feedback: 'Hello' }), multipart]) {
      const request = new Request('https://example.test/feedback', { method: 'POST', body });
      const form = await readServerActionForm(request);
      expect(form).toBeInstanceOf(FormData);
      expect((form as FormData).get('feedback')).toBe('Hello');
    }
  });

  it('preserves request cancellation', async () => {
    const controller = new AbortController();
    const request = new Request('https://example.test/feedback', {
      method: 'POST',
      body: new URLSearchParams(),
      signal: controller.signal,
    });
    controller.abort();
    await expect(readServerActionForm(request)).rejects.toMatchObject({ name: 'AbortError' });
  });
});
