type LcpEntry = PerformanceEntry & { element?: Element | null; url?: string };
type RenderResource = PerformanceResourceTiming & { renderBlockingStatus?: string };

function resourceUrl(value?: string): string | undefined {
  if (!value || !/^https?:\/\//i.test(value)) return undefined;
  try {
    const url = new URL(value);
    return `${url.origin}${url.pathname}`.slice(0, 512);
  } catch {
    return undefined;
  }
}

function elementName(element?: Element | null): string | undefined {
  const tag = element?.tagName.toLowerCase();
  if (!tag) return undefined;
  const validToken = /^[a-z0-9_-]{1,80}$/i;
  if (element?.id && validToken.test(element.id)) return `${tag}#${element.id}`;
  const className = element
    ?.getAttribute?.('class')
    ?.split(/\s+/)
    .find(name => validToken.test(name));
  return className ? `${tag}.${className}` : tag;
}

export function describeLcp(
  entry: LcpEntry,
  nav: PerformanceNavigationTiming | undefined,
  fcpMs: number | undefined,
  resources: readonly RenderResource[]
) {
  const lcp = entry.startTime;
  const firstByte = nav?.responseStart;
  const ttfbMs =
    typeof firstByte === 'number' && firstByte > 0 && firstByte <= lcp ? firstByte : undefined;
  const finished = resources.filter(
    resource => resource.responseEnd > resource.startTime && resource.responseEnd <= lcp
  );
  const image = finished.filter(resource => resource.name === entry.url).at(-1);
  const blockingStylesheets = finished
    .filter(
      resource =>
        resource.renderBlockingStatus === 'blocking' && /\.css(?:[?#]|$)/i.test(resource.name)
    )
    .sort((left, right) => right.responseEnd - left.responseEnd)
    .slice(0, 3)
    .flatMap(resource => {
      const url = resourceUrl(resource.name);
      return url ? [{ url, startMs: resource.startTime, endMs: resource.responseEnd }] : [];
    });
  const info = {
    element: elementName(entry.element),
    resourceUrl: resourceUrl(entry.url),
    ttfbMs,
    fcpMs: typeof fcpMs === 'number' && fcpMs <= lcp ? fcpMs : undefined,
    blockingStylesheets,
  };
  if (ttfbMs === undefined) return info;
  if (image) {
    const start = Math.max(ttfbMs, image.requestStart || image.startTime);
    const end = Math.max(start, image.responseEnd);
    if (end <= lcp) {
      return {
        ...info,
        resourceDelayMs: start - ttfbMs,
        resourceDurationMs: end - start,
        renderDelayMs: lcp - end,
      };
    }
  }
  const tag = entry.element?.tagName.toUpperCase();
  return entry.url || tag === 'IMG' || tag === 'VIDEO' || tag === 'IMAGE'
    ? { ...info, afterTtfbMs: lcp - ttfbMs }
    : { ...info, renderDelayMs: lcp - ttfbMs };
}
