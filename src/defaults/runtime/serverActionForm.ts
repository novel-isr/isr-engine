export function actionMediaType(request: Request): string | undefined {
  return request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
}

export async function readServerActionForm(request: Request): Promise<FormData | Response> {
  request.signal.throwIfAborted();
  const type = actionMediaType(request);
  if (type !== 'multipart/form-data' && type !== 'application/x-www-form-urlencoded') {
    return new Response('Unsupported Server Action form content type', { status: 415 });
  }
  try {
    return await request.formData();
  } catch (error) {
    request.signal.throwIfAborted();
    if (!(error instanceof TypeError)) throw error;
    return new Response('Malformed Server Action form', { status: 400 });
  }
}

export class InvalidActionRequest extends Error {
  override name = 'InvalidActionRequest';
  constructor(
    message: string,
    readonly status = 400
  ) {
    super(message);
  }
}

export function validateActionReference(reference: string): void {
  const [moduleId, exportName, extra] = reference.split('#', 3);
  if (!moduleId?.trim() || !exportName?.trim() || extra !== undefined) {
    throw new InvalidActionRequest(
      'Invalid Server Action reference: expected module and export name'
    );
  }
}

export async function decodeActionForm<T>(
  form: FormData,
  decode: (form: FormData) => Promise<T>
): Promise<T> {
  for (const key of form.keys()) {
    if (key.startsWith('$ACTION_ID_')) validateActionReference(key.slice('$ACTION_ID_'.length));
  }
  try {
    // Bound references are opaque React data. Let React decode them before classifying
    // the Vite manifest's specific invalid-reference assertion.
    return await decode(form);
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === 'TinyAssertionError' &&
      error.stack?.includes('resolveServerReference')
    ) {
      throw new InvalidActionRequest('Invalid Server Action reference in form binding');
    }
    throw error;
  }
}
