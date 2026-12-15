import { describe, expect, it, vi } from 'vitest';
import { readServerActionForm, decodeActionForm, InvalidActionRequest } from '../serverActionForm';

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

describe('action binding validation', () => {
  it('rejects a malformed reference before invoking React', async () => {
    const form = new FormData();
    form.set('$ACTION_ID_module', '');
    const decode = vi.fn();
    await expect(decodeActionForm(form, decode)).rejects.toMatchObject({
      status: 400,
      message: expect.stringContaining('export name'),
    });
    expect(decode).not.toHaveBeenCalled();
  });

  it('preserves valid bindings and propagates unrelated decoder failures', async () => {
    const form = new FormData();
    form.set('$ACTION_ID_module#save', '');
    const save = () => 'saved';
    expect(await decodeActionForm(form, async () => save)).toBe(save);
    const failure = new Error('TinyAssertionError');
    await expect(
      decodeActionForm(form, async () => {
        throw failure;
      })
    ).rejects.toBe(failure);
    failure.stack = 'Error: TinyAssertionError\n at resolveServerReference (react)';
    await expect(
      decodeActionForm(form, async () => {
        throw failure;
      })
    ).rejects.toBeInstanceOf(InvalidActionRequest);
  });
});
