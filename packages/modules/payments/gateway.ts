/**
 * The adapter contract (P2-20 section 2.2) and the one way an adapter reaches the network (D2606).
 * An adapter is one `Gateway`. It never holds a host that came from a setting, a form or an answer.
 */
export type Mode = 'test' | 'live'

/** One connection, opened: its mode, the values of its fields, and the only way to reach the network. */
export interface Conn {
  mode: Mode
  values: Readonly<Record<string, string>>
  call(method: 'GET' | 'POST', path: string, init?: { headers?: Record<string, string>; body?: string }): Promise<{ status: number; json: unknown }>
}

/** A captured payment. `amount` is in the currency's own smallest unit. `refunded`: given back in full at the gateway. */
export type Captured = { id: string; amount: number; currency: string; paidAt: Date; method: 'upi' | 'card' | 'bank_transfer' | 'other'; refunded: boolean }

/** Thrown by an adapter or by `call`. The message is fixed text: no answer body, key or address. */
export class GatewayError extends Error {
  constructor(readonly kind: 'unreachable' | 'refused_keys' | 'too_many' | 'not_found' | 'bad_answer', readonly httpStatus?: number) {
    super(`payment gateway: ${kind.replace('_', ' ')}`)
  }
}

export interface Gateway {
  id: string
  label: string
  currencies: readonly string[]
  /** A test key never fits a live connection (D2642). */
  fields: { name: string; label: string; secret: boolean; pattern: Record<Mode, RegExp> }[]
  /** The only host this adapter calls. */
  apiHosts: Record<Mode, string>
  /** A checkout URL on any other host is refused (`checkoutUrlAllowed`). */
  checkoutHosts: readonly string[]
  create(c: Conn, a: { reference: string; amount: number; currency: string; description: string; returnUrl: string; expiresAt: Date }): Promise<{ gatewayRef: string; url: string }>
  /** Throws `bad_answer` when the answer names another reference or gateway reference. */
  status(c: Conn, a: { reference: string; gatewayRef: string }): Promise<{ state: 'open' | 'processing' | 'closed'; captured: Captured[] }>
  /** One payment by the gateway's own id; null: not captured (D2636). */
  payment(c: Conn, id: string): Promise<Captured | null>
  /** Cut f. null: signature refused. */
  readNotice?(c: Conn, headers: Headers, raw: Uint8Array): Promise<{ reference?: string; gatewayRef?: string } | null>
  /** A harmless read: are these keys accepted? */
  probe(c: Conn): Promise<void>
}

const TIMEOUT_MS = 8_000
const BODY_LIMIT = 1_048_576

async function readLimited(res: Response): Promise<string> {
  if (!res.body) return ''
  const chunks: Uint8Array[] = []
  let size = 0
  // Leaving the loop early cancels the stream. Content-Length is the sender's word and is not used.
  for await (const chunk of res.body) {
    size += chunk.byteLength
    if (size > BODY_LIMIT) throw new GatewayError('bad_answer', res.status)
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/** The gateway's own error code, when it looks like one and is not one of our values. */
function errorCode(json: unknown, values: Readonly<Record<string, string>>): string {
  const j = json as { code?: unknown; error?: { code?: unknown } } | null
  const code = j?.error?.code ?? j?.code
  if (typeof code !== 'string' || !/^[A-Za-z0-9_.-]{1,64}$/.test(code)) return ''
  return Object.values(values).some((v) => v.includes(code) || code.includes(v)) ? '' : ` ${code}`
}

/**
 * Open a connection. `send` exists for tests, which point the adapter's https host at a local fake.
 * @throws {GatewayError} `refused_keys` when a field is missing or does not fit the mode.
 */
export function connect(gateway: Gateway, mode: Mode, values: Readonly<Record<string, string>>, send: typeof fetch = fetch): Conn {
  for (const f of gateway.fields) {
    const v = values[f.name]
    if (typeof v !== 'string' || !f.pattern[mode].test(v)) throw new GatewayError('refused_keys')
  }
  const origin = `https://${gateway.apiHosts[mode]}`
  return {
    mode,
    values,
    async call(method, path, init) {
      // The leading slash keeps the path from extending the host; the origin check is the second lock.
      const url = path.startsWith('/') ? new URL(origin + path) : null
      if (!url || url.origin !== origin || url.username || url.password) throw new GatewayError('bad_answer')
      let status: number
      let text: string
      try {
        const res = await send(url.href, { method, headers: init?.headers, body: init?.body, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) })
        status = res.status
        text = await readLimited(res)
      } catch (e) {
        // fetch quotes header values, which are keys: nothing of its error travels on.
        throw e instanceof GatewayError ? e : new GatewayError('unreachable')
      }
      let json: unknown = null
      let parsed = true
      if (text) try { json = JSON.parse(text) } catch { parsed = false }
      if (status >= 400) console.warn(`payments: ${gateway.id} answered ${status}${errorCode(json, values)}`)
      if (status === 401 || status === 403) throw new GatewayError('refused_keys', status)
      if (status === 429) throw new GatewayError('too_many', status)
      if (status >= 500) throw new GatewayError('unreachable', status)
      if (status < 300 && !parsed) throw new GatewayError('bad_answer', status)
      return { status, json }
    },
  }
}

/** May a payer be sent to this address? Only https on a host the adapter lists, with no port or user. */
export function checkoutUrlAllowed(gateway: Gateway, url: string): boolean {
  const u = URL.parse(url)
  return !!u && u.protocol === 'https:' && !u.port && !u.username && !u.password && gateway.checkoutHosts.includes(u.hostname)
}
