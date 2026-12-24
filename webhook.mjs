import { createHmac, timingSafeEqual } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { BlockList, isIPv4 } from 'node:net'
import { Agent, request } from 'node:https'

const blocked = new BlockList()
for (const cidr of ['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16',
  '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24', '192.88.99.0/24', '192.168.0.0/16',
  '198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/3']) {
  const [ip, bits] = cidr.split('/')
  blocked.addSubnet(ip, Number(bits))
}

export function equal(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

export function validateCallback(value) {
  const url = new URL(value)
  if (url.protocol !== 'https:' || url.username || url.password || url.hash || url.port ||
      !/(^|[.])(openai|chatgpt)[.]com$/.test(url.hostname)) throw new Error('invalid_callback')
  return url
}

export function sign(subscription, id, body, now = Date.now()) {
  const time = String(Math.floor(now / 1000))
  const keys = [subscription.secret]
  if (subscription.previousUntil > now) keys.push(subscription.previous)
  const signatures = keys.map(secret => {
    const hmac = createHmac('sha256', Buffer.from(secret.slice(6), 'base64'))
    return 'v1,' + hmac.update(id + '.' + time + '.' + body).digest('base64')
  })
  return { 'Content-Type': 'application/json', 'webhook-id': id, 'webhook-timestamp': time,
    'webhook-signature': signatures.join(' '), 'X-MCP-Subscription-Id': subscription.id }
}

async function resolvePublic(hostname, proxy, signal) {
  let addresses
  if (proxy) {
    // Resolve externally so the local proxy's synthetic DNS records are never used as dial targets.
    const res = await fetch('https://dns.google/resolve?type=A&name=' + encodeURIComponent(hostname),
      { redirect: 'error', signal })
    if (!res.ok) throw new Error('dns_failed')
    const json = await res.json()
    addresses = (json.Answer ?? []).filter(record => record.type === 1).map(record => record.data)
  } else {
    addresses = (await lookup(hostname, { all: true, family: 4 })).map(record => record.address)
  }
  if (!addresses.length || addresses.some(ip => !isIPv4(ip) || blocked.check(ip))) throw new Error('invalid_address')
  return addresses[Math.floor(Math.random() * addresses.length)]
}

export async function deliver(subscription, id, payload, abort) {
  const url = validateCallback(subscription.url)
  const body = JSON.stringify(payload)
  if (Buffer.byteLength(body) > 262144) return { status: 413 }
  const signal = AbortSignal.any([abort, AbortSignal.timeout(10000)])
  const proxy = process.env.https_proxy || process.env.HTTPS_PROXY
  const address = await resolvePublic(url.hostname, proxy, signal)
  signal.throwIfAborted()
  const agent = new Agent({ keepAlive: false, proxyEnv: proxy ? { HTTPS_PROXY: proxy } : {} })
  return new Promise((resolve, reject) => {
    const req = request({
      hostname: address, servername: url.hostname, method: 'POST', path: url.pathname + url.search,
      signal, agent, headers: { host: url.hostname, ...sign(subscription, id, body) }
    }, res => {
      let response = ''
      res.setEncoding('utf8')
      res.on('data', chunk => {
        response += chunk
        if (response.length > 16384) res.destroy(new Error('response_too_large'))
      })
      res.on('end', () => resolve({ status: res.statusCode, response }))
      res.on('error', reject)
    })
    req.on('error', reject)
    req.end(body)
  }).finally(() => agent.destroy())
}
