function invalidOrigin(): TypeError {
  return new TypeError('server.frameOrigins must contain only exact HTTPS origins');
}

export function resolveFrameOrigins(origins: readonly string[] | undefined): string[] {
  if (origins === undefined) return [];
  if (!Array.isArray(origins)) throw invalidOrigin();
  const resolved = origins.map((value: unknown) => {
    if (typeof value !== 'string' || /[\s,*;]/.test(value)) throw invalidOrigin();
    const url = URL.parse(value);
    if (!url || url.protocol !== 'https:' || (value !== url.origin && value !== url.origin + '/')) {
      throw invalidOrigin();
    }
    return url.origin;
  });
  return [...new Set(resolved)];
}
