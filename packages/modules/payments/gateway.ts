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
  constructor(readonly kind: 'unreachable' | 'refused_keys' | 'too_many' | 'not_found' | 'bad_answer', readonly httpStatus?: number,
    readonly fault?: PaymentFault) {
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

/** Why a payment an adapter returned cannot be stored, or is not the one that was asked for. */
export type PaymentFault = 'id' | 'amount' | 'currency' | 'date' | 'method' | 'refunded' | 'other_payment'
/** A returned payment that was refused. Money may be behind it: a person has to be told. */
export type Refused = { fault: PaymentFault; received: unknown }

// Printable, bounded, and never "." or "..", which in a path would ask for something else.
const PAYMENT_ID = /^(?!\.+$)[\x21-\x7e]{1,200}$/

/** null: the payment can be stored as it is. An unexpected amount or currency is not a fault: it is reported. */
export function paymentFault(payment: unknown, askedId?: string): PaymentFault | null {
  const p = (payment ?? {}) as Partial<Record<keyof Captured, unknown>>
  if (typeof p.id !== 'string' || !PAYMENT_ID.test(p.id)) return 'id'
  if (askedId !== undefined && p.id !== askedId) return 'other_payment'
  if (!Number.isSafeInteger(p.amount) || (p.amount as number) <= 0) return 'amount'
  if (typeof p.currency !== 'string' || !/^[A-Z]{3}$/.test(p.currency)) return 'currency'
  // The years catch seconds read as milliseconds and the reverse; an invalid date has year NaN.
  const year = p.paidAt instanceof Date ? p.paidAt.getUTCFullYear() : NaN // locale-ok: a UTC year as a sanity bound, no calendar day is derived
  if (!(year >= 2000 && year <= 9999)) return 'date'
  if (!['upi', 'card', 'bank_transfer', 'other'].includes(p.method as string)) return 'method'
  return typeof p.refunded === 'boolean' ? null : 'refunded'
}

/**
 * The only way the module asks about payments: callers never use `gateway.status` or `gateway.payment`.
 * One bad entry does not hide the good ones beside it; it comes back in `refused`.
 */
export async function askStatus(gateway: Gateway, c: Conn, a: { reference: string; gatewayRef: string }) {
  const answer = await gateway.status(c, a)
  if (!Array.isArray(answer?.captured) || !['open', 'processing', 'closed'].includes(answer.state)) throw new GatewayError('bad_answer')
  const captured: Captured[] = []
  const refused: Refused[] = []
  for (const p of answer.captured) {
    const fault = paymentFault(p)
    if (fault) refused.push({ fault, received: p })
    else captured.push(p)
  }
  return { state: answer.state, captured, refused }
}

/** One payment by its id; null: not captured. A refused answer throws `bad_answer` with its `fault`. */
export async function askPayment(gateway: Gateway, c: Conn, id: string): Promise<Captured | null> {
  if (!PAYMENT_ID.test(id)) throw new GatewayError('not_found')
  const p = await gateway.payment(c, id)
  if (p === null) return null
  const fault = paymentFault(p, id)
  if (fault) throw new GatewayError('bad_answer', undefined, fault)
  return p
}

const TIMEOUT_MS = 8_000
const BODY_LIMIT = 1_048_576

async function readLimited(res: Response, reader: ReadableStreamDefaultReader<Uint8Array>): Promise<string> {
  const chunks: Uint8Array[] = []
  let size = 0
  // Content-Length is the sender's word and is not used.
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return Buffer.concat(chunks).toString('utf8')
    size += value.byteLength
    if (size > BODY_LIMIT) throw new GatewayError('bad_answer', res.status)
    chunks.push(value)
  }
}

/**
 * One request and its whole answer within 8 s, by our own timer: the abort signal given to `fetch` can be lost
 * once the headers are in and memory is cleaned up, and the body would then be awaited for ever (NEW-1833).
 */
async function exchange(send: typeof fetch, url: string, init: RequestInit): Promise<{ status: number; text: string }> {
  const stop = new AbortController()
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new GatewayError('unreachable')), TIMEOUT_MS)
  })
  const answer = async () => {
    const res = await send(url, { ...init, signal: stop.signal })
    reader = res.body?.getReader()
    return { status: res.status, text: reader ? await readLimited(res, reader) : '' }
  }
  try {
    return await Promise.race([answer(), late])
  } finally {
    clearTimeout(timer)
    // Releases the socket of a stalled or oversized answer; after a whole one both do nothing.
    stop.abort()
    reader?.cancel().catch(() => {})
  }
}

/**
 * The gateway's own error code for the log, only when it looks like `BAD_REQUEST_ERROR` or `card_declined`: short,
 * one case, no digit (so no encoded key and no telephone number), and not part of one of our values.
 */
function errorCode(json: unknown, values: Readonly<Record<string, string>>): string {
  const j = json as { code?: unknown; error?: { code?: unknown } } | null
  const code = j?.error?.code ?? j?.code
  if (typeof code !== 'string') return ''
  const c = code.toLowerCase()
  const safe = /^(?:[a-z_]{1,40}|[A-Z_]{1,40})$/.test(code) &&
    !Object.values(values).some((v) => v.toLowerCase().includes(c) || c.includes(v.toLowerCase()))
  return safe ? ` ${code}` : ' unrecognised'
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
  const conn: Conn = {
    mode,
    values,
    async call(method, path, init) {
      // The leading slash keeps the path from extending the host; the origin check is the second lock.
      const url = path.startsWith('/') ? new URL(origin + path) : null
      if (!url || url.origin !== origin || url.username || url.password) throw new GatewayError('bad_answer')
      let status: number
      let text: string
      try {
        ;({ status, text } = await exchange(send, url.href, { method, headers: init?.headers, body: init?.body, redirect: 'error' }))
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
  // Not enumerable: logging a connection must not print the keys.
  return Object.defineProperty(conn, 'values', { enumerable: false })
}

/** May a payer be sent to this address? Only https on a host the adapter lists, with no port or user. */
export function checkoutUrlAllowed(gateway: Gateway, url: string): boolean {
  const u = URL.parse(url)
  return !!u && u.protocol === 'https:' && !u.port && !u.username && !u.password && gateway.checkoutHosts.includes(u.hostname)
}
