/**
 * Which meeting links are accepted, and how they are rebuilt (decisions 2763 to 2765). A link is a key: nothing
 * here opens it, and only the host, the path and the one query field a provider needs survive.
 */
export type Provider = 'zoom' | 'google_meet' | 'teams'
type Rule = { provider: Provider; host: (h: string) => boolean; path: RegExp; keep: readonly string[] }

const RULES: readonly Rule[] = [
  { provider: 'zoom', host: (h) => h === 'zoom.us' || h.endsWith('.zoom.us'), path: /^\/j\/[0-9]{9,11}$/, keep: ['pwd'] },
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
  const zoom = u.hostname === 'zoom.us' || u.hostname.endsWith('.zoom.us')
  if (zoom && (path.startsWith('/s/') || PERSONAL.some((k) => u.searchParams.has(k)))) return { problem: 'link_personal' }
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
