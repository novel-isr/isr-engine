// Inspect tag boundaries as single-byte text so match indices are byte offsets.
// The original UTF-8 bytes, including partial code points, never get re-encoded.
const scan = new TextDecoder('latin1');
const encode = new TextEncoder();
const opening = /<head\b[^>]*>/i;
const closing = /<\/head\s*>/i;

// A rendered fragment has no document head. Don't scan templates or inline
// scripts inside it, or keep copying a 256-byte overlap until the stream ends.
const bodyRoot =
  /^\s*(?:<!doctype\s+html\s*>\s*)?(?:<html\b[^>]*>\s*)?<(?:body|main|div|section|article)(?=[\s>])/i;

export function injectHeadExtras(
  source: ReadableStream<Uint8Array>,
  html?: string,
  seo?: string
): ReadableStream<Uint8Array> {
  if (!html && !seo) return source;
  // Encode only if the corresponding tag is found.
  let prefix = seo;
  let suffix = html;
  let tail: Uint8Array | undefined;
  const reader = source.getReader();
  let cancelled = false;
  let atStart = true;
  // Don't pipe through an extra writable queue. The HTTP reader determines
  // when to parse the next frame, including after both tags have been found.
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          while (!cancelled) {
            const frame = await reader.read();
            if (cancelled) return;
            if (frame.done) {
              reader.releaseLock();
              if (tail) controller.enqueue(tail);
              controller.close();
              return;
            }
            let chunk = frame.value;
            if (!prefix && !suffix) {
              controller.enqueue(chunk);
              return;
            }
            if (tail) {
              const joined = new Uint8Array(tail.length + chunk.length);
              joined.set(tail);
              joined.set(chunk, tail.length);
              chunk = joined;
              tail = undefined;
            }
            const text = scan.decode(chunk);
            if (atStart && bodyRoot.test(text)) {
              prefix = suffix = undefined;
              controller.enqueue(chunk);
              return;
            }
            const start = prefix && opening.exec(text);
            const end = suffix && closing.exec(text);
            const left = start ? start.index + start[0].length : -1;
            const right = end ? end.index : -1;
            if (right >= 0 && left > right) prefix = undefined;
            // Keep only a bounded overlap until the next tag. Insert both fragments
            // in a single frame to avoid additional writes by the HTTP bridge.
            const consumed = Math.max(0, left, right);
            const waiting = (prefix && !start && !end) || (suffix && !end);
            const limit = waiting ? Math.max(consumed, chunk.length - 256) : chunk.length;
            if (limit < chunk.length) tail = new Uint8Array(chunk.subarray(limit));
            if (!limit) continue;
            atStart = false;
            const before = prefix && start ? encode.encode('\n    ' + prefix + '\n') : undefined;
            const after = suffix && end ? encode.encode('\n    ' + suffix + '\n  ') : undefined;
            if (!before && !after) {
              controller.enqueue(chunk.subarray(0, limit));
              return;
            }
            const out = new Uint8Array(limit + (before?.length ?? 0) + (after?.length ?? 0));
            let cursor = 0;
            let added = 0;
            if (before) {
              out.set(chunk.subarray(0, left));
              out.set(before, left);
              cursor = left;
              added = before.length;
              prefix = undefined;
            }
            if (after) {
              out.set(chunk.subarray(cursor, right), cursor + added);
              out.set(after, right + added);
              cursor = right;
              added += after.length;
              suffix = undefined;
              prefix = undefined;
            }
            out.set(chunk.subarray(cursor, limit), cursor + added);
            controller.enqueue(out);
            return;
          }
        } catch (error) {
          if (!cancelled) {
            void reader.cancel(error).catch(() => undefined);
            reader.releaseLock();
            throw error;
          }
        }
      },
      cancel(reason) {
        cancelled = true;
        const done = reader.cancel(reason);
        reader.releaseLock();
        return done;
      },
    },
    { highWaterMark: 0 }
  );
}
