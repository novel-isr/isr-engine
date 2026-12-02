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
