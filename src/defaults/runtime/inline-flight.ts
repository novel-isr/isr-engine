import { isUtf8 } from 'node:buffer';
const encode = new TextEncoder();
const endTags = '</body></html>';
const trailer = encode.encode(endTags);

// Each inline script is self-contained. Split multibyte characters and opaque
// binary rows travel as bytes, never as replacement characters.
function script(frame: Uint8Array, prefix: string, last: boolean) {
  const bytes = Buffer.from(frame.buffer, frame.byteOffset, frame.byteLength);
  const suffix = last ? ')</script></body></html>' : ')</script>';
  if (!isUtf8(bytes)) {
    const data = 'Uint8Array.from(atob("' + bytes.toString('base64') + '"),c=>c.charCodeAt(0))';
    return Buffer.from(prefix + data + suffix, 'latin1');
  }
  // Only ASCII bytes need escaping. Keep UTF-8 bytes in a one-byte string
  // through JSON quoting, then write them verbatim without transcoding.
  let quoted = JSON.stringify(bytes.toString('latin1'));
  if (quoted.includes('<')) quoted = quoted.replaceAll('<', '\\u003c');
  return Buffer.from(prefix + quoted + suffix, 'latin1');
}

/**
 * React has completed all boundaries. Preserve HTML frames and append Flight
 * before the document trailer without an extra timer or HTML transcoding.
 * Pending Suspense trees still use the progressive interleaver.
 */
export function inlineReadyFlight(
  html: ReadableStream<Uint8Array>,
  flight: ReadableStream<Uint8Array>,
  nonce?: string
): ReadableStream<Uint8Array> {
  const attr = nonce
    ? ' nonce="' + nonce.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;') + '"'
    : '';
  const prefix = Buffer.from('<script' + attr + '>(self.__FLIGHT_DATA||=[]).push(').toString(
    'latin1'
  );
  const document = html.getReader();
  const payload = flight.getReader();
  // The last queued read resolves closed before our await resumes. Never wait
  // for it: a still-open producer must be able to stream a partial payload.
  let drained = false;
  void payload.closed.then(
    () => {
      drained = true;
    },
    () => undefined
  );
  let inHtml = true;
  let tail: Uint8Array | undefined;
  let stopped = false;

  function stop(reason?: unknown) {
    stopped = true;
    for (const reader of [document, payload]) {
      void reader.cancel(reason).catch(() => undefined);
      reader.releaseLock();
    }
  }

  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          while (inHtml) {
            const { done, value } = await document.read();
            if (stopped) return;
            if (done) {
              inHtml = false;
              if (tail && tail.length !== trailer.length) controller.enqueue(tail);
              tail = undefined;
              break;
            }
            if (!value.length) continue;
            let chunk = value;
            if (tail) {
              const joined = new Uint8Array(tail.length + value.length);
              joined.set(tail);
              joined.set(value, tail.length);
              chunk = joined;
              tail = undefined;
            }
            // Only hold back a possible closing tag, even when split across frames.
            let end = chunk.length;
            for (let i = Math.max(0, end - trailer.length); i < end; i++) {
              if (chunk[i] !== trailer[0]) continue;
              let j = i + 1;
              while (j < end && chunk[j] === trailer[j - i]) j++;
              if (j === end) {
                tail = chunk.subarray(i);
                end = i;
                break;
              }
            }
            if (end) {
              controller.enqueue(end === chunk.length ? chunk : chunk.subarray(0, end));
              return;
            }
          }
          const frame = await payload.read();
          if (stopped) return;
          if (!frame.done) {
            controller.enqueue(script(frame.value, prefix, drained));
            if (!drained) return;
          }
          document.releaseLock();
          payload.releaseLock();
          if (frame.done) controller.enqueue(trailer.slice());
          controller.close();
        } catch (error) {
          if (!stopped) stop(error);
          throw error;
        }
      },
      cancel: stop,
    },
    { highWaterMark: 0 }
  );
}
