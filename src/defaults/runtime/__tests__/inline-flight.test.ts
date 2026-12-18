import { expect, it, vi } from 'vitest';
import { inlineReadyFlight } from '../inline-flight';

const text = new TextEncoder();
function stream(...chunks: Uint8Array[]) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

it('preserves arbitrary Flight bytes, escapes script boundaries and emits one HTML trailer', async () => {
  const html = text.encode('<html><body>中文</body></html>');
  const payload = text.encode('0:"</ScRiPt><!--<script>🌏"\n');
  const binary = Uint8Array.of(0xff, 1, 2, 3, 128);
  const parts = [payload, binary, text.encode('🌏').slice(0, 2), text.encode('🌏').slice(2)];
  for (let split = html.length - 15; split <= html.length; split++) {
    const output = await new Response(
      inlineReadyFlight(
        stream(html.subarray(0, split), html.subarray(split)),
        stream(...parts),
        'abc'
      )
    ).text();
    expect(output.startsWith('<html><body>中文<script nonce="abc">')).toBe(true);
    expect(output.endsWith('</script></body></html>')).toBe(true);
    expect(output.match(/<\/body>/g)).toHaveLength(1);
    const scripts = [...output.matchAll(/<script nonce="abc">([^<]+)<\/script>/g)];
    expect(scripts.length).toBeGreaterThan(0);
    const received: Buffer[] = [];
    for (const [, script] of scripts) {
      const arg = script.slice(script.indexOf('.push(') + 6, -1);
      if (arg.startsWith('"')) received.push(Buffer.from(JSON.parse(arg)));
      else received.push(Buffer.from(arg.match(/atob\("([^"]+)"\)/)![1], 'base64'));
    }
    expect(Buffer.concat(received)).toEqual(Buffer.concat(parts));
  }
});

it('propagates cancellation to both producers', async () => {
  const cancel = vi.fn();
  const output = inlineReadyFlight(new ReadableStream({ cancel }), new ReadableStream({ cancel }));
  await output.cancel();
  expect(cancel).toHaveBeenCalledTimes(2);
});

it('emits a queued final Flight frame and the document trailer in one write', async () => {
  const output = inlineReadyFlight(
    stream(text.encode('<body>ok</body></html>')),
    stream(text.encode('0:"ok"\n'))
  );
  const reader = output.getReader();
  const decode = new TextDecoder();
  expect(decode.decode((await reader.read()).value)).toBe('<body>ok');
  expect(decode.decode((await reader.read()).value)).toMatch(/<\/script><\/body><\/html>$/);
  expect((await reader.read()).done).toBe(true);
});

it('delivers a script before the next Flight frame is ready', async () => {
  let send!: ReadableStreamDefaultController<Uint8Array>;
  const stream2 = new ReadableStream<Uint8Array>({
    start(c) {
      send = c;
      c.enqueue(text.encode('first'));
    },
  });
  const reader = inlineReadyFlight(stream(), stream2).getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toContain('first');
  send.enqueue(text.encode('second'));
  send.close();
  expect(new TextDecoder().decode((await reader.read()).value)).toContain('second');
  expect((await reader.read()).done).toBe(true);
});

it('quotes large UTF-8 rows without changing controls, BOM, Unicode or nonce attributes', async () => {
  const row =
    '\uFEFF' +
    Array.from({ length: 128 }, (_, i) => String.fromCharCode(i)).join('') +
    '日語 français 中文 \u0080 \u00ff 🌏 </SCRIPT>\n'.repeat(3000);
  const data = text.encode('xx' + row + 'yy');
  const html = await new Response(
    inlineReadyFlight(stream(), stream(data.subarray(2, -2)), 'ñ"<>')
  ).text();
  expect(html.startsWith('<script nonce="ñ&quot;&lt;>">')).toBe(true);
  const arg = html.slice(html.indexOf('.push(') + 6, html.indexOf(')</script>'));
  expect(arg).not.toContain('<');
  expect(JSON.parse(arg)).toEqual(row);
});
