import type { IntlPayload } from './seo-runtime';

export type FlightIntl = Omit<IntlPayload, 'messages'> & {
  messages: IntlPayload['messages'] | string;
};

// Cache only the serialized dictionary. Metadata and the React tree remain request-local.
const encoded = new WeakMap<object, string | null>();

type Dictionary = IntlPayload['messages'];

// Preserve shared references, getters, exotic values and cycles by letting
// React transport those dictionaries unchanged. Never freeze application data.
function translations(
  value: object,
  seen: Set<object>,
  depth: number,
  copy: boolean
): Dictionary | undefined {
  if (
    depth > 32 ||
    seen.has(value) ||
    Object.getPrototypeOf(value) !== Object.prototype ||
    (!copy && !Object.isFrozen(value))
  )
    return;
  seen.add(value);
  const snapshot: Dictionary | undefined = copy ? {} : undefined;
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || key === '__proto__' || key === '$$typeof') return;
    const field = Object.getOwnPropertyDescriptor(value, key);
    if (!field?.enumerable || !('value' in field)) return;
    const child: unknown = field.value;
    if (typeof child === 'string') {
      if (snapshot) snapshot[key] = child;
    } else {
      if (typeof child !== 'object' || !child) return;
      const nested = translations(child, seen, depth + 1, copy);
      if (!nested) return;
      if (snapshot) snapshot[key] = nested;
    }
  }
  return snapshot ? Object.freeze(snapshot) : (value as Dictionary);
}

function serialize(messages: Dictionary) {
  const json = JSON.stringify(messages);
  return json.length >= 2048 ? json : null;
}

// Called at dictionary refresh, outside the per-request path.
export function snapshotFlightIntl(intl: IntlPayload): IntlPayload {
  const messages = translations(intl.messages, new Set(), 0, true);
  if (!messages) return intl;
  const json = serialize(messages);
  if (!json) return intl;
  encoded.set(messages, json);
  return { ...intl, messages };
}

/** Opt-in. React handles the string framing, escaping and streaming as usual. */
export function encodeFlightIntl(intl: IntlPayload): FlightIntl {
  const { messages } = intl;
  let json = encoded.get(messages);
  if (json === undefined) {
    if (!Object.isFrozen(messages)) return intl;
    json = translations(messages, new Set(), 0, false) ? serialize(messages) : null;
    encoded.set(messages, json);
  }
  return json ? { ...intl, messages: json } : intl;
}

export interface FlightSnapshot {
  json: string;
  messages: Dictionary;
}

export function flightSnapshot(
  intl: IntlPayload | null | undefined,
  wire: FlightIntl | null | undefined
): FlightSnapshot | undefined {
  if (!intl || typeof wire?.messages !== 'string') return;
  const messages = intl.messages;
  if (encoded.get(messages) !== wire.messages) return;
  return { json: wire.messages, messages };
}

export function decodeFlightIntl(
  intl: FlightIntl | null | undefined,
  snapshot?: FlightSnapshot
): IntlPayload | null | undefined {
  if (!intl || typeof intl.messages !== 'string') return intl as IntlPayload | null | undefined;
  const messages =
    snapshot?.json === intl.messages
      ? snapshot.messages
      : (JSON.parse(intl.messages) as Dictionary);
  return { ...intl, messages };
}
