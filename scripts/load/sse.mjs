// Chat stream load measurement (P2-28a, plan check NEW-952). Test-only, no dependencies: `fetch` streams.
// Run from a second machine against ONE web replica of a staging hub:
//
//   node scripts/load/sse.mjs --base https://staging.example --cookies cookies.txt --conversation <uuid> \
//     [--streams-per-user 5] [--rate 20] [--seconds 300] [--host name.example]
//
// cookies.txt: one session cookie value per line (`authjs.session-token=...`); every user must be a member of
// the conversation. 200 users x 5 streams = 1000; run twice, or use 400 users, for the 2000-stream gate.
// It opens the streams, sends --rate messages a second through POST /messages round robin, and reports the poke
// latency (send to `event: poke`) and the 5xx count. Gate: poke p95 under 1 s, no 5xx, and web RSS under 1.3 GB
// (sample `docker stats web-a` yourself every 5 s while it runs).
import { Buffer } from 'node:buffer'
import { readFileSync } from 'node:fs'
import { clearInterval, setInterval, setTimeout } from 'node:timers'
/* global fetch, AbortController, crypto */

const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : fallback }
const base = arg('base'), conversation = arg('conversation')
const cookies = readFileSync(arg('cookies'), 'utf8').split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
const perUser = Number(arg('streams-per-user', 5)), rate = Number(arg('rate', 20)), seconds = Number(arg('seconds', 300))
const host = arg('host')
if (!base || !conversation || cookies.length === 0) { console.error('usage: see the header of this file'); process.exit(2) }
const headers = (cookie) => ({ cookie, ...(host ? { host } : {}) })

const sent = new Map() // seq -> send time
const latencies = []
let errors5xx = 0, opened = 0, refused = 0
const stop = new AbortController()

async function stream(cookie) {
  for (;;) {
    if (stop.signal.aborted) return
    try {
      const res = await fetch(`${base}/api/v1/stream`, { headers: headers(cookie), signal: stop.signal })
      if (res.status >= 500) errors5xx++
      if (res.status !== 200) { refused++; await new Promise((r) => setTimeout(r, 3000)); continue }
      opened++
      let buf = ''
      for await (const chunk of res.body) {
        buf += Buffer.from(chunk).toString('utf8')
        for (let end; (end = buf.indexOf('\n\n')) >= 0; buf = buf.slice(end + 2)) {
          const m = /^data: (.*)$/m.exec(buf.slice(0, end))
          if (!buf.startsWith('event: poke') || !m) continue
          const t = sent.get(JSON.parse(m[1]).s)
          if (t) latencies.push(Date.now() - t)
        }
      }
    } catch { if (stop.signal.aborted) return }
  }
}

async function send(cookie, i) {
  const res = await fetch(`${base}/api/v1/modules/chat/messages`, {
    method: 'POST', headers: { ...headers(cookie), 'content-type': 'application/json', 'idempotency-key': crypto.randomUUID(), origin: base },
    body: JSON.stringify({ conversationId: conversation, body: `load ${i}` }),
  })
  if (res.status >= 500) errors5xx++
  if (res.ok) { const { seq } = await res.json(); sent.set(seq, Date.now()) }
}

for (const c of cookies) for (let k = 0; k < perUser; k++) void stream(c)
await new Promise((r) => setTimeout(r, 5000))
let i = 0
const timer = setInterval(() => { for (let k = 0; k < rate / 10; k++) void send(cookies[i++ % cookies.length], i) }, 100)
await new Promise((r) => setTimeout(r, seconds * 1000))
clearInterval(timer)
await new Promise((r) => setTimeout(r, 3000))
stop.abort()
latencies.sort((a, b) => a - b)
const p = (q) => latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * q))] ?? null
console.log(JSON.stringify({ streams: cookies.length * perUser, opened, refused, sent: sent.size, pokes: latencies.length, p50: p(0.5), p95: p(0.95), p99: p(0.99), errors5xx }, null, 2))
process.exit(errors5xx === 0 && (p(0.95) ?? Infinity) < 1000 ? 0 : 1)
