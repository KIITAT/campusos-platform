// Load times of the ten most used pages in a real browser: first and repeat visit, office network and mobile. Run on its own, with no other load.
// The certificate must be trusted (certutil into $HOME/.pki/nssdb): a browser told to ignore a bad one keeps nothing in its cache, and every visit looks like the first.
// node browser.cjs > pages.csv   (TIMES = visits per figure, HOST = the college's address on this machine)
const { chromium } = require('playwright')
const TIMES = Number(process.env.TIMES || 3), HOST = process.env.HOST || 'college.pixan.test'
const PAGES = [['s000123', '/', 'Student home'], ['s000123', '/m/attendance/me', 'My attendance'], ['s000123', '/m/examinations/me', 'My results'], ['s000123', '/m/fees/me', 'My fees'], ['s000123', '/m/notices/inbox', 'Inbox'],
  ['s000123', '/m/academic', 'Timetable'], ['t00012', '/', 'Teacher home'], ['t00012', '/m/attendance', 'Teacher attendance'], ['p000400', '/m/parents', 'My children'], ['o00010', '/m/fees/dues', 'Fee dues (office)']]
const NETS = { office: { latency: 5, mbit: 100 }, mobile: { latency: 150, mbit: 1.6 } }
const NET = process.env.NET, FROM = Number(process.env.FROM || 0) // one network only, from page number FROM on
const mid = (a) => a.slice().sort((x, y) => x - y)[Math.floor(a.length / 2)]
;(async () => {
  const b = await chromium.launch({ args: [`--host-resolver-rules=MAP *.pixan.test 127.0.0.1`, '--no-proxy-server'] })
  console.log('network,visit,page,first_byte_ms,content_ms,largest_content_ms,loaded_ms,kilobytes,requests,longest_content_ms')
  for (const [net, n] of Object.entries(NETS).filter(([k]) => !NET || k === NET)) for (const [who, path, name] of PAGES.slice(FROM)) {
    const got = { first: [], repeat: [] }
    for (let k = 0; k < TIMES; k++) {
      const c = await b.newContext({ viewport: net === 'mobile' ? { width: 390, height: 844 } : { width: 1366, height: 768 } })
      await c.addCookies([{ name: '__Secure-authjs.session-token', value: 'load-' + who, domain: HOST, path: '/', secure: true, httpOnly: true }])
      for (const visit of ['first', 'repeat']) {
        const p = await c.newPage(), cdp = await c.newCDPSession(p)
        let bytes = 0, requests = 0
        await cdp.send('Network.enable')
        await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: n.latency, downloadThroughput: n.mbit * 125000, uploadThroughput: n.mbit * 125000 })
        cdp.on('Network.loadingFinished', (e) => { bytes += e.encodedDataLength; requests++ })
        await p.addInitScript(() => { globalThis.lcp = 0; new PerformanceObserver((l) => { for (const e of l.getEntries()) globalThis.lcp = e.startTime }).observe({ type: 'largest-contentful-paint', buffered: true }) })
        await p.goto(`https://${HOST}${path}`, { waitUntil: 'load', timeout: 90000 })
        await p.waitForTimeout(800)
        const t = await p.evaluate(() => { const v = performance.getEntriesByType('navigation')[0], f = performance.getEntriesByName('first-contentful-paint')[0]; return { ttfb: v.responseStart, fcp: f ? f.startTime : 0, lcp: globalThis.lcp, load: v.loadEventEnd } })
        got[visit].push({ ...t, bytes, requests }); await p.close()
      }
      await c.close()
    }
    for (const visit of ['first', 'repeat']) { const g = got[visit], m = (k) => Math.round(mid(g.map((x) => x[k]))); console.log([net, visit, name, m('ttfb'), m('fcp'), m('lcp'), m('load'), Math.round(m('bytes') / 1024), m('requests'), Math.round(Math.max(...g.map((x) => x.lcp)))].join(',')) }
  }
  await b.close()
})()
