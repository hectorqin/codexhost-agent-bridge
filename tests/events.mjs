import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createBridge } from '../bridge.mjs'

const fail = msg => { console.error('FAIL ' + msg); process.exit(1) }
const check = (cond, msg) => { if (!cond) fail(msg); console.log('ok - ' + msg) }
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

const agentPort = 19101
const localPort = 19102
const mcpPort = 19103
const killer = setTimeout(() => fail('overall timeout'), 40000)

let requireAuth = false
const fake = createServer((req, res) => {
  if (requireAuth && req.headers.authorization !== 'Bearer test') return res.writeHead(401).end()
  let raw = ''
  req.on('data', chunk => { raw += chunk })
  req.on('end', () => {
    const msg = JSON.parse(raw || '{}')
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id ?? null, result: {} }))
  })
})

const dir = mkdtempSync(join(tmpdir(), 'ch-poll-'))
const threadDir = join(dir, 'threads')
mkdirSync(threadDir, { recursive: true })
const sessionId = 'f4a924d7-f367-4dc9-a1e3-a8989750f81e'
const hostThreadId = '537afb4d-7f0d-4976-8b36-27405a975631'
writeFileSync(join(threadDir, hostThreadId + '.json'), JSON.stringify({
  formatVersion: 1, hostThreadId, harnessId: 'mydot', archived: false,
  nativeSessionRef: { harnessId: 'mydot', nativeSessionId: sessionId, formatVersion: 1 }
}))
const config = { mcpKey: 'mcp-test-key', localKey: 'local-test-key', localPort, mcpPort, agentDockPort: agentPort,
  timeoutMs: 8000, hostThreadsDir: threadDir }
const delivered = []
const { mcp, local } = createBridge(dir, config, async (sub, id, payload) => {
  if (payload.type === 'verification') return {status: 200, response: JSON.stringify({challenge: payload.challenge})}
  delivered.push(payload.data)
  return {status: 202}
})

const mcpCall = async (method, params) => {
  const r = await fetch('http://127.0.0.1:' + mcpPort + '/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: 'Bearer test' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'x' + Date.now() + Math.random(), method, params })
  })
  return JSON.parse(await r.text())
}
const submit = (rid, text, bot_id = 'muse', session_id = 's1') => fetch('http://127.0.0.1:' + localPort + '/submit', {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: 'Bearer local-test-key' },
  body: JSON.stringify({ request_id: rid, session_id, cwd: 'C:/x', text, model: 'm', thinking: 't', bot_id })
}).then(r => r.json().then(j => ({ status: r.status, j })))
const botParams = extra => ({ name: 'ch.message.created', arguments: { bot_id: 'muse' }, ...extra })

async function main() {
  check((await mcpCall('events/list', {})).error === 'AgentDock 鉴权失败', 'unprotected upstream denied even with a bearer header')
  requireAuth = true
  const initialize = await mcpCall('initialize', { protocolVersion: '2025-11-25' })
  check(initialize.result?.capabilities?.events && initialize.result?.capabilities?.tools,
    'initialize advertises events and tools')
  const listed = (await mcpCall('events/list', {})).result
  const catalog = listed?.events?.find(item => item.name === 'ch.message.created')
  check(catalog?.delivery?.length === 1 && catalog.delivery[0] === 'webhook',
    'ChatGPT event catalog advertises only the supported webhook delivery')
  check(catalog?.payloadSchema?.properties?.host_thread_id?.type === 'string',
    'event catalog advertises optional host_thread_id')
  const dot = {name:'ch.message.created', arguments:{bot_id:'dot'}}
  const delivery = {mode:'webhook', url:'https://chatgpt.com/test', secret:'whsec_' + Buffer.alloc(32).toString('base64')}
  check((await mcpCall('events/subscribe', {...dot, delivery})).result?.id, 'Dot webhook challenge')
  const turn = submit('dot1', 'hello dot', 'dot', sessionId)
  check((await mcpCall('events/poll', dot)).error?.code === -32602, 'poll cannot consume Dot webhook')
  while (!delivered.length) await sleep(10)
  check(delivered[0].bot_id === 'dot' && delivered[0].request_id === 'dot1' &&
    delivered[0].host_thread_id === hostThreadId, 'Dot webhook routing resolves host_thread_id')
  const cached = submit('dot3', 'cached session', 'dot', sessionId)
  while (delivered.length < 2) await sleep(10)
  check(delivered[1].host_thread_id === hostThreadId, 'resolved host_thread_id is cached')
  await mcpCall('tools/call', {name:'ch_reply',arguments:{request_id:'dot3',text:'answer cached'}})
  check((await cached).j.text === 'answer cached', 'cached event replies normally')
  await mcpCall('tools/call', {name:'ch_reply',arguments:{request_id:'dot1',text:'answer dot'}})
  check((await turn).j.text === 'answer dot', 'Dot reply reaches original turn')
  const unknown = submit('dot2', 'unknown session', 'dot', '00000000-0000-0000-0000-000000000000')
  while (delivered.length < 3) await sleep(10)
  check(!Object.hasOwn(delivered[2], 'host_thread_id'), 'unknown session omits host_thread_id')
  await mcpCall('tools/call', {name:'ch_reply',arguments:{request_id:'dot2',text:'answer unknown'}})
  check((await unknown).j.text === 'answer unknown', 'event without host_thread_id still replies')
  const sub = await mcpCall('events/subscribe', botParams({ delivery: { mode: 'poll' } }))
  check(sub.result && typeof sub.result.id === 'string', 'poll subscription accepted')
  const pushCheck = await mcpCall('events/subscribe', {
    name: 'ch.message.created', arguments: { bot_id: 'muse-extra' }, delivery: { mode: 'push' }
  })
  check(typeof pushCheck.result?.id === 'string', 'draft push mode remains accepted for non-ChatGPT clients')

  const p1 = submit('r1', 'hello one')
  const poll1 = (await mcpCall('events/poll', botParams({ cursor: null, timeoutMs: 3000 }))).result
  check(poll1.events.length === 1 && poll1.events[0].eventId === 'evt_r1', 'poll returns the queued event')

  const poll2 = (await mcpCall('events/poll', botParams({ cursor: poll1.nextCursor, timeoutMs: 500 }))).result
  check(poll2.events.length === 0, 'advancing the cursor acknowledges the event')

  const reply1 = (await mcpCall('tools/call', { name: 'ch_reply', arguments: { request_id: 'r1', text: 'answer one' } })).result
  check(reply1.content[0].text === 'Delivered', 'ch_reply delivers the answer')
  const r1 = await p1
  check(r1.status === 200 && r1.j.text === 'answer one', 'submit returns the answer to its original turn')

  const p2 = submit('r2', 'hello two')
  const res2 = await fetch('http://127.0.0.1:' + mcpPort + '/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'text/event-stream', authorization: 'Bearer test' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 's2', method: 'events/stream', params: botParams({ cursor: null }) })
  })
  check(res2.status === 200 && String(res2.headers.get('content-type')).includes('text/event-stream'), 'stream responds as event-stream')
  const reader = res2.body.getReader()
  const decoder = new TextDecoder()
  let seen = ''
  const until = Date.now() + 5000
  while (!seen.includes('evt_r2') && Date.now() < until) {
    const chunk = await reader.read()
    if (chunk.done) break
    seen += decoder.decode(chunk.value)
  }
  check(seen.includes('event: message') && seen.includes('evt_r2'), 'stream pushes the queued event')
  await reader.cancel()

  await mcpCall('tools/call', { name: 'ch_reply', arguments: { request_id: 'r2', text: 'answer two' } })
  const r2 = await p2
  check(r2.status === 200 && r2.j.text === 'answer two', 'second turn answered through the stream')

  const saved = JSON.parse(readFileSync(join(dir, 'events.json'), 'utf8'))
  check(saved.events.length === 0, 'delivered events are removed from the durable queue')

  const eventsLog = readFileSync(join(dir, 'bridge.log'), 'utf8')
  check(eventsLog.includes('events events/list events=1'), 'event discovery is logged')
  check(eventsLog.includes('events events/subscribe mode=webhook bot=dot'), 'webhook subscriptions are logged')

  mcp.close(); local.close(); fake.close()
  clearTimeout(killer)
  rmSync(dir, {recursive:true, force:true})
  console.log('all checks passed')
  process.exit(0)
}

fake.listen(agentPort, '127.0.0.1')
local.listen(localPort, '127.0.0.1')
mcp.listen(mcpPort, '127.0.0.1')
sleep(300).then(main).catch(error => fail(error.stack || String(error)))
