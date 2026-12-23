/**
 * Which meeting links are accepted, and how they are rebuilt (decisions 2763 to 2765). A link is a key: nothing
 * here opens it, and only the host, the path and the one query field a provider needs survive.
 */
export type Provider = 'zoom' | 'google_meet' | 'teams'
type Rule = { provider: Provider; host: (h: string) => boolean; path: RegExp; keep: readonly string[] }

/** The labels the table's CHECK accepts, so that the database is never the one to refuse a host. */
const zoomHost = (h: string) => /^([a-z0-9-]+\.)*zoom\.us$/.test(h)

/**
 * A provider's address inside free text: with or without a scheme, in any case, and in the disguises the link check
 * itself reads through (port, percent-encoding, backslash, full-width or soft-hyphenated letters). A provider's
 * name alone is not an address.
 */
const ADDRESS = /(?<![a-z0-9-])(zoom\.us|meet\.google\.com|teams\.microsoft\.com)(:\d*)?[/\\]/
export function holdsAddress(text: string): boolean {
  // Percent-encoded bytes first, as UTF-8: an encoded host is normalised after it is decoded.
  const decoded = text.replace(/(%[0-9a-f]{2})+/gi, (run) => Buffer.from(run.replaceAll('%', ''), 'hex').toString('utf8'))
  const plain = decoded.normalize('NFKC').replace(/\p{Default_Ignorable_Code_Point}/gu, '')
  return ADDRESS.test(plain.replaceAll('\u3002', '.').toLowerCase())
}

const RULES: readonly Rule[] = [
  { provider: 'zoom', host: zoomHost, path: /^\/j\/[0-9]{9,11}$/, keep: ['pwd'] },
  { provider: 'google_meet', host: (h) => h === 'meet.google.com', path: /^\/[a-z]{3,10}-[a-z]{3,10}-[a-z]{3,10}$/, keep: [] },
  { provider: 'teams', host: (h) => h === 'teams.microsoft.com', path: /^\/l\/meetup-join\/[A-Za-z0-9%._@:-]{10,400}\/[0-9]{1,20}$/, keep: ['context'] },
  { provider: 'teams', host: (h) => h === 'teams.microsoft.com', path: /^\/meet\/[0-9]{9,20}$/, keep: ['p'] },
]
/** Zoom puts these in links that belong to one person: `zak` starts the meeting as the host. */
const PERSONAL = ['zak', 'tk']

export type LinkProblem = 'link_not_allowed' | 'link_personal'
export function parseMeetingLink(raw: string): { provider: Provider; url: string } | { problem: LinkProblem } {
  const text = raw.trim()
  if (text.length > 2000 || !/^https:\/\/[\x21-\x7e]+$/i.test(text) || /[\\<>"'`]/.test(text)) return { problem: 'link_not_allowed' }
  const u = URL.parse(text)
  if (!u || u.protocol !== 'https:' || u.port || u.username || u.password) return { problem: 'link_not_allowed' }
  const path = u.pathname.replace(/\/$/, '')
  if (zoomHost(u.hostname) && (path.startsWith('/s/') || PERSONAL.some((k) => u.searchParams.has(k)))) return { problem: 'link_personal' }
  const rule = RULES.find((r) => r.host(u.hostname) && r.path.test(path))
  if (!rule) return { problem: 'link_not_allowed' }
  const clean = new URL(`https://${u.hostname}${path}`)
  for (const k of rule.keep) {
    const v = u.searchParams.get(k)
    if (v) clean.searchParams.set(k, v)
  }
  // Rebuilding can make a link longer than what was typed, and longer than the table holds.
  if (clean.href.length > 2000) return { problem: 'link_not_allowed' }
  return { provider: rule.provider, url: clean.href }
}
