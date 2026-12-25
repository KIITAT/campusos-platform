/** RFC 5987: the name survives any browser, and an ASCII fallback for the old ones. */
function disposition(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, '_')
  const utf8 = encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
  return `attachment; filename="${ascii}"; filename*=UTF-8''${utf8}`
}

/** The attachment as a download: never rendered in the page that links it (decision 1961). */
export function attachmentResponse(name: string, mediaType: string, body: Buffer): Response {
  return new Response(body as BodyInit, { headers: {
    'content-type': mediaType, 'content-disposition': disposition(name), 'x-content-type-options': 'nosniff',
    'content-security-policy': 'sandbox', 'cache-control': 'private, no-store',
  } })
}
