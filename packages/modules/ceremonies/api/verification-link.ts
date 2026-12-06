/**
 * The address a printed certificate's QR code points at (P1-09d, decision 1028).
 * It comes from configuration and the saved tenant, never from the request that
 * asked for the PDF, and carries the code in the fragment so it never reaches a
 * request line, a log or a referrer.
 */

// Slugs the web host never serves as a tenant (web lib/subdomain.ts).
const RESERVED = new Set(['www', 'api', 'auth', 'admin', 'app', 'static', 'cdn'])
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/

/** A DNS name of at least two labels, no IP literal; null when it is not one. */
function dnsName(value: string | null | undefined): string | null {
  const host = (value ?? '').trim().toLowerCase()
  if (!host || host.length > 253) return null
  const labels = host.split('.')
  if (labels.length < 2 || !labels.every((l) => LABEL.test(l))) return null
  if (/^\d+$/.test(labels[labels.length - 1]!)) return null
  return host
}

export function certificateVerificationUrl(
  inst: { slug: string; customDomain: string | null },
  code: string,
  rootDomain: string | undefined,
  production: boolean,
): string | null {
  if (!/^[A-Za-z0-9_-]+$/.test(code)) return null
  const path = `/verify/certificate#${code}`
  const slug = inst.slug.trim().toLowerCase()
  const slugOk = LABEL.test(slug) && !RESERVED.has(slug)
  const root = (rootDomain ?? '').trim().toLowerCase()

  if (slugOk) {
    const local = /^localhost(?::(\d{1,5}))?$/.exec(root)
    if (!production && local && (local[1] === undefined || (Number(local[1]) >= 1 && Number(local[1]) <= 65535))) {
      return `http://${slug}.localhost${local[1] ? `:${Number(local[1])}` : ''}${path}`
    }
    const host = dnsName(root)
    if (host && dnsName(`${slug}.${host}`)) return `https://${slug}.${host}${path}`
  }
  const custom = dnsName(inst.customDomain)
  return custom ? `https://${custom}${path}` : null
}
