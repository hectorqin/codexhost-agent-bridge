import { createServer } from 'node:http'
import { request as proxyRequest } from 'node:http'
import { createHash, randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { deliver, equal, validateCallback } from './webhook.mjs'
import { botIdPattern, readConfig, root } from './dot/bridge-client.mjs'
import { advertise, argumentsSummary, createAgentDockClient, failure, summarize } from './agentdock-client.mjs'
import { createEventQueue } from './event-queue.mjs'
import { createThreadResolver } from './thread-context.mjs'

const eventName = 'ch.message.created'
const ttl = 7 * 86400000
const fields = ['request_id', 'session_id', 'cwd', 'text', 'model', 'thinking']
const schema = names => ({ type: 'object', required: names, additionalProperties: false,
  properties: Object.fromEntries(names.map(name => [name, { type: 'string', minLength: 1 }])) })
const botFilter = { type: 'string', pattern: botIdPattern.source,
  description: 'The exact lowercase CodexHost bot alias, e.g. muse. Omit only for the default inbox.' }
const event = { name: eventName, description: 'A CodexHost message addressed to one bot. Subscribe with your bot_id.',
  delivery: ['webhook'], inputSchema: { ...schema([]), properties: { bot_id: botFilter } },
  payloadSchema: {
    ...schema([...fields, 'bot_id']),
    properties: { ...schema([...fields, 'bot_id']).properties,
      host_thread_id: { type: 'string', pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$',
        description: 'The CodexHost host thread ID for --parent-thread when delegating.' } }
  } }
const replyTool = {
  name: 'ch_reply', description: 'Return the final answer to the original CodexHost turn. Use its exact request_id once.',
  inputSchema: schema(['request_id', 'text']),
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }
}
const progressTool = {
  ...replyTool, name: 'ch_progress',
  description: 'Post a short progress update to the original CodexHost turn using the event request_id. Keep the turn open.',
  annotations: { ...replyTool.annotations, idempotentHint: false }
}
const success = status => status >= 200 && status < 300
const valid = (value, names) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === names.length && names.every(key => typeof value[key] === 'string' && value[key].trim())

function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(body))
}

async function read(req) {
  if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') throw new Error('expected_json')
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 1024 * 1024) throw new Error('too_large')
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

function rpcError(code, message, reason) {
  return Object.assign(new Error(message), { rpc: { code, message, ...(reason && { data: { reason } }) } })
}

function toolResult(text, isError = false) {
  return { content: [{ type: 'text', text }], isError }
}

export function createBridge(directory, config, post = deliver) {
  const file = join(directory, 'subscription.json')
  // Background processes have no console, so delivery outcomes are written to a file for diagnosis.
  const logFile = join(directory, 'bridge.log')
  function log(message) {
    try { appendFileSync(logFile, new Date().toISOString() + ' ' + message + '\n', { mode: 0o600 }) }
    catch (error) { console.error('Bridge log unavailable', error.code) }
  }
  const owner = createHash('sha256').update(config.mcpKey).digest('hex')
  const stored = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null
  // Older installations stored the default inbox as one subscription object.
  const subscriptions = new Map()
  for (const entry of stored?.subscriptions ?? [stored]) {
    if (entry?.owner === owner) subscriptions.set(entry.botId ?? 'default', entry)
  }
  const pending = new Map()
  const completed = new Map()
  const queue = createEventQueue(join(directory, 'events.json'))
  const codexhostDataDir = config.codexhostDataDir ?? process.env.CODEXHOST_DATA_DIR ??
    (basename(directory) === 'dot-bridge' ? join(directory, '..') : join(homedir(), '.codexhost'))
  const resolveHostThreadId = createThreadResolver(config.hostThreadsDir ??
    join(codexhostDataDir, 'mapping-store', 'threads'))
  const agentDock = createAgentDockClient(config.agentDockPort ?? 18765)
  function active(botId) {
    const entry = subscriptions.get(botId)
    return entry?.expires > Date.now() ? entry : null
  }
  let changes = Promise.resolve()

  function persist(botId, next) {
    const entries = [...subscriptions.values()].filter(entry =>
      (entry.botId ?? 'default') !== botId && entry.expires > Date.now())
    if (next) entries.push(next)
    writeFileSync(file + '.tmp', JSON.stringify({ subscriptions: entries }), { mode: 0o600 })
    renameSync(file + '.tmp', file)
    subscriptions.clear()
    for (const entry of entries) subscriptions.set(entry.botId ?? 'default', entry)
    for (const task of pending.values()) {
      if (task.botId === botId && task.subscriptionId !== next?.id) {
        task.finish(409, { error: botId + ' 订阅已解除，请重新订阅' })
      }
    }
  }

  function logRequest(method, details) {
    log('events ' + method + (details ? ' ' + details : ''))
  }

  async function change(method, params) {
    const { name, delivery, ttlMs } = params
    const filters = params.arguments ?? {}
    const empty = valid(filters, [])
    const mode = delivery?.mode
    if (method === 'events/subscribe') logRequest(method, 'mode=' + mode + ' bot=' + (filters.bot_id ?? 'default'))
    if (name !== eventName || !['webhook', 'poll', 'push', 'stream'].includes(mode) ||
        (!empty && (!valid(filters, ['bot_id']) || !botIdPattern.test(filters.bot_id)))) {
      throw rpcError(-32602, 'Expected ch.message.created with optional lowercase bot_id and webhook, poll or push delivery')
    }
    const botId = filters.bot_id ?? 'default'
    const subscription = active(botId)
    let url = null
    if (mode === 'webhook') {
      try { url = validateCallback(delivery.url).href }
      catch { throw rpcError(-32015, 'CallbackEndpointError', 'invalid_url') }
    }
    const canonical = botId === 'default' ? {} : { bot_id: botId }
    // Webhook ids keep their original formula, so existing Dot subscriptions stay recognised.
    const key = mode === 'webhook' ? [owner, url, name, canonical] : [owner, mode, name, canonical]
    const id = 'sub_' + createHash('sha256').update(JSON.stringify(key)).digest('hex')
    if (method === 'events/unsubscribe') {
      logRequest(method, 'mode=' + mode + ' bot=' + botId)
      if (subscriptions.get(botId)?.id === id) persist(botId, null)
      return {}
    }
    if (mode !== 'webhook') {
      if (subscription && subscription.id !== id) throw rpcError(-32602, botId + ' 已被订阅，请选其他名称或先解除原订阅')
      if (ttlMs != null && (!Number.isSafeInteger(ttlMs) || ttlMs < 1)) throw rpcError(-32602, 'Invalid ttlMs')
      // Keep stream as a legacy persisted mode; protocol clients advertise and subscribe with push.
      const queued = { id, owner, botId, mode, expires: Date.now() + Math.min(ttlMs ?? ttl, ttl) }
      persist(botId, queued)
      return { id, refreshBefore: new Date(queued.expires).toISOString(), cursor: null, truncated: false }
    }
    const { secret } = delivery
    if (typeof secret !== 'string' || !/^whsec_[A-Za-z0-9+/]{32,86}={0,2}$/.test(secret) ||
        Buffer.from(secret.slice(6), 'base64').length > 64 ||
        Buffer.from(secret.slice(6), 'base64').toString('base64').replace(/=+$/, '') !== secret.slice(6).replace(/=+$/, '')) {
      throw rpcError(-32602, 'Invalid webhook secret')
    }
    if (ttlMs != null && (!Number.isSafeInteger(ttlMs) || ttlMs < 1)) throw rpcError(-32602, 'Invalid ttlMs')
    if (subscription && subscription.id !== id) throw rpcError(-32602, botId + ' 已被订阅，请选其他名称或先解除原订阅')
    const same = subscription?.id === id
    const next = { id, owner, botId, url, secret, verified: same ? subscription.verified : 0 }
    if (same && secret !== subscription.secret) {
      next.previous = subscription.secret
      next.previousUntil = Date.now() + 300000
    } else if (same && subscription.previousUntil > Date.now()) {
      next.previous = subscription.previous
      next.previousUntil = subscription.previousUntil
    }
    if (Date.now() - next.verified > 300000) {
      const challenge = randomUUID()
      try {
        const result = await post(next, 'verify_' + randomUUID(), { type: 'verification', challenge }, new AbortController().signal)
        if (!success(result.status) || !equal(JSON.parse(result.response).challenge, challenge)) throw new Error('challenge_failed')
        next.verified = Date.now()
      } catch (error) {
        const reason = error.name === 'TimeoutError' ? 'timeout' : 'challenge_failed'
        log('callback verification failed: ' + reason + ' ' + (error.code ?? ''))
        throw rpcError(-32015, 'CallbackEndpointError', reason)
      }
    }
    next.expires = Date.now() + Math.min(ttlMs ?? ttl, ttl)
    persist(botId, next)
    return { id, refreshBefore: new Date(next.expires).toISOString(), cursor: null, truncated: false }
  }

  // Pull and stream read the same durable queue. A cursor acknowledges everything the consumer has handled.
  function eventCursor(value) {
    if (value === undefined || value === null) return null
    const number = Number(value)
    if (!Number.isSafeInteger(number) || number < 0 || String(number) !== String(value)) throw rpcError(-32602, 'Invalid cursor')
    return number
  }

  function queuedSubscription(params) {
    const botId = params.arguments?.bot_id ?? 'default'
    const entry = active(botId)
    if (params.name !== eventName || !['poll', 'push', 'stream'].includes(entry?.mode)) {
      throw rpcError(-32602, 'No active poll or stream subscription for ' + botId)
    }
    return botId
  }

  function queuedEvent(item) {
    return { eventId: item.eventId, cursor: String(item.seq), timestamp: item.payload.timestamp, name: eventName, data: item.payload.data }
  }

  async function poll(params) {
    const botId = queuedSubscription(params)
    const cursor = eventCursor(params.cursor)
    const wait = Math.min(Math.max(Number(params.timeoutMs) || 0, 0), 50000)
    let items = queue.read(botId, cursor)
    if (!items.length && wait) {
      await queue.waitFor(botId, wait)
      items = queue.read(botId, null)
    }
    const last = items.at(-1)
    return { events: items.map(queuedEvent), nextCursor: last ? String(last.seq) : cursor === null ? null : String(cursor) }
  }

  // Server-sent events push the same queue. Reconnecting with a cursor acknowledges what was handled.
  function streamEvents(req, res, params) {
    const botId = queuedSubscription(params)
    const subscriptionId = active(botId).id
    queue.read(botId, eventCursor(params.cursor))
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' })
    let lastSent = 0
    const finish = () => { clearInterval(heartbeat); unsubscribe(); res.end() }
    const push = () => {
      if (res.destroyed) return finish()
      for (const item of queue.read(botId, null)) {
        if (active(botId)?.id !== subscriptionId) return finish()
        if (item.seq <= lastSent) continue
        lastSent = item.seq
        res.write('id: ' + item.seq + '\nevent: message\ndata: ' + JSON.stringify(queuedEvent(item)) + '\n\n')
      }
    }
    const unsubscribe = queue.subscribe(botId, push)
    const heartbeat = setInterval(() => {
      if (res.destroyed || active(botId)?.id !== subscriptionId) return finish()
      res.write(': keep-alive\n\n')
    }, 15000)
    res.on('close', finish)
    push()
  }

  async function rpc(method, params) {
    switch (method) {
      case 'initialize': {
        const versions = ['2025-03-26', '2025-06-18', '2025-11-25']
        const protocolVersion = versions.includes(params.protocolVersion) ? params.protocolVersion : versions.at(-1)
        return { protocolVersion, capabilities: { events: {}, tools: {} }, serverInfo: { name: 'ch-dot', version: '1.0.0' } }
      }
      case 'ping': return {}
      case 'events/list': {
        logRequest(method, 'events=1')
        return { events: [event] }
      }
      case 'events/poll': return poll(params)
      case 'events/subscribe':
      case 'events/unsubscribe': {
        const work = changes.then(() => change(method, params))
        changes = work.catch(() => {})
        return work
      }
      case 'tools/call': {
        if (![replyTool.name, progressTool.name].includes(params.name) || !valid(params.arguments, ['request_id', 'text'])) {
          throw rpcError(-32602, 'Expected ch_reply or ch_progress with request_id and text')
        }
        const { request_id, text } = params.arguments
        const task = pending.get(request_id)
        if (params.name === progressTool.name) {
          if (!task?.streaming) return toolResult('No active streaming turn for this request_id', true)
          if (text.length > 4096) return toolResult('Progress exceeds 4096 characters', true)
          task.publish({ type: 'progress', text })
          return toolResult('Progress delivered')
        }
        if (task) {
          if (task.calls.size) return toolResult('Wait for pending AgentDock calls before replying', true)
          completed.set(request_id, createHash('sha256').update(text).digest('hex'))
          if (completed.size > 2048) completed.delete(completed.keys().next().value)
          task.finish(200, { text })
          return toolResult('Delivered')
        }
        if (completed.get(request_id) === createHash('sha256').update(text).digest('hex')) return toolResult('Already delivered')
        return toolResult('Unknown, cancelled, expired or already answered request_id', true)
      }
      default: throw rpcError(-32601, 'Method not found')
    }
  }

  const bridgeTools = [replyTool.name, progressTool.name]

  function upstreamResult({ status, body }) {
    if (status !== 200 || !body) throw rpcError(-32603, 'AgentDock 返回 HTTP ' + status)
    if (body.error) throw Object.assign(new Error(body.error.message), { rpc: body.error })
    return body.result
  }

  async function agentDockTools(headers) {
    try {
      const result = upstreamResult(await agentDock.call({ jsonrpc: '2.0', id: 'ch-tools-list', method: 'tools/list', params: {} }, headers)) ?? {}
      const tools = Array.isArray(result.tools) ? result.tools : []
      tools.forEach(advertise)
      return tools
    } catch (error) {
      log('AgentDock tools unavailable: ' + (error.code ?? error.message))
      return []
    }
  }

  // Records CH activity only for calls that name the active turn's request_id.
  async function callAgentDock(msg, headers) {
    const { name, arguments: args = {} } = msg.params ?? {}
    if (!Object.hasOwn(args, 'ch_request_id')) return upstreamResult(await agentDock.call(msg, headers))
    const task = pending.get(args.ch_request_id)
    if (!task?.streaming) throw rpcError(-32602, 'Expected the request_id of an active CH turn')
    delete args.ch_request_id
    const callId = randomUUID()
    const started = Date.now()
    log('AgentDock call ' + name + ' keys=' + (Object.keys(args).join(',') || '(none)') + ' types=' + JSON.stringify(Object.fromEntries(Object.entries(args).map(([k, v]) => [k, typeof v === 'string' ? 'string:' + v.length : typeof v]))))
    let outcome = failure('AgentDock 连接中断，执行结果未知')
    task.calls.add(callId)
    task.publish({ type: 'tool.start', callId, tool: name, args: argumentsSummary(args) })
    try {
      const response = await agentDock.call(msg, headers, task.controller.signal)
      outcome = summarize(response.body, response.status)
      log('AgentDock ' + name + ' HTTP ' + response.status + ' ' + outcome.outcome.status)
      return upstreamResult(response)
    } finally {
      task.calls.delete(callId)
      task.publish({ type: 'tool.end', callId, durationMs: Date.now() - started, ...outcome })
    }
  }

  // Every MCP request, including event subscriptions and reply tools, needs credentials that AgentDock accepts.
  async function authorized(headers) {
    // A local AgentDock can allow anonymous access. Require it to reject a credential-free request first.
    const probe = await agentDock.challenge()
    if (probe.status !== 401) return { ok: false }
    if (!headers.authorization) return { ok: false, challenge: probe.headers['www-authenticate'] }
    const { status, body, headers: upstream } = await agentDock.call({ jsonrpc: '2.0', id: 'ch-auth', method: 'ping' }, headers)
    if (status === 200 && body?.result !== undefined) return { ok: true }
    // AgentDock's challenge points at the public OAuth metadata, so ChatGPT can start the OAuth flow from it.
    return { ok: false, challenge: upstream?.['www-authenticate'] }
  }

  function unauthorized(res, challenge) {
    const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
    if (challenge) headers['WWW-Authenticate'] = challenge
    res.writeHead(401, headers)
    res.end(JSON.stringify({ error: 'AgentDock 鉴权失败' }))
  }

  // Bridge tools stay local. Every other tool and the merged tool list come from AgentDock.
  async function route(msg, headers) {
    if (msg.method === 'tools/list') return { tools: [replyTool, progressTool, ...(await agentDockTools(headers))] }
    if (msg.method === 'tools/call' && !bridgeTools.includes(msg.params?.name)) return callAgentDock(msg, headers)
    return rpc(msg.method, msg.params ?? {})
  }

  const mcp = createServer(async (req, res) => {
    // One public origin serves both MCP and OAuth: forward the OAuth paths to AgentDock unchanged.
    const oauthPaths = ['/.well-known/oauth-protected-resource', '/.well-known/oauth-authorization-server', '/oauth', '/register']
    if (oauthPaths.some(path => req.url === path || req.url.startsWith(path + '/') || req.url.startsWith(path + '?'))) {
      const upstream = proxyRequest({ hostname: '127.0.0.1', port: config.agentDockPort ?? 18765, path: req.url, method: req.method,
        headers: { ...req.headers, host: '127.0.0.1:' + (config.agentDockPort ?? 18765) } }, response => {
        res.writeHead(response.statusCode, response.headers)
        response.pipe(res)
      })
      upstream.on('error', () => send(res, 502, { error: 'AgentDock 不可用' }))
      req.pipe(upstream)
      return
    }
    if (req.url !== '/mcp' || req.headers.origin) return send(res, 404, {})
    if (req.method !== 'POST') return res.writeHead(405, { Allow: 'POST' }).end()
    let id = null
    try {
      const msg = await read(req)
      if (msg?.jsonrpc !== '2.0' || typeof msg.method !== 'string') throw rpcError(-32600, 'Invalid request')
      const auth = await authorized(req.headers)
      if (!auth.ok) return unauthorized(res, auth.challenge)
      if (!Object.hasOwn(msg, 'id')) return res.writeHead(202).end()
      id = msg.id
      if (msg.method === 'events/stream') return streamEvents(req, res, msg.params ?? {})
      const result = await route(msg, req.headers)
      send(res, 200, { jsonrpc: '2.0', id, result })
    } catch (error) {
      send(res, 200, { jsonrpc: '2.0', id, error: error.rpc ?? { code: -32603, message: 'Invalid request or server error' } })
    }
  })

  async function dispatch(task, payload) {
    const { signal } = task.controller
    for (const wait of [0, 1000, 3000, 9000]) {
      if (wait) await delay(wait, undefined, { signal })
      if (signal.aborted) return
      const destination = active(task.botId)
      if (task.subscriptionId !== destination?.id) {
        log(payload.eventId + ' bot=' + task.botId + ' subscription changed before delivery')
        break
      }
      let result
      try { result = await post(destination, payload.eventId, payload, signal) }
      catch (error) {
        if (signal.aborted) return
        log(payload.eventId + ' bot=' + task.botId + ' delivery error: ' + (error.code ?? error.name))
        continue
      }
      const status = result.status
      log(payload.eventId + ' bot=' + task.botId + ' callback HTTP ' + status)
      if (signal.aborted || success(status)) return
      if (status === 410 && active(task.botId) === destination) persist(task.botId, null)
      if (status !== 408 && status !== 429 && status < 500) {
        task.finish(502, { error: 'Dot webhook 拒收，HTTP ' + status })
        return
      }
    }
    log(payload.eventId + ' bot=' + task.botId + ' gave up after retries')
    task.finish(502, { error: 'Dot 事件投递失败，请检查订阅和网络' })
  }

  function status() {
    const bots = [...subscriptions.keys()].filter(id => active(id))
    const details = bots.map(botId => {
      const entry = subscriptions.get(botId)
      return { botId, mode: entry.mode ?? 'webhook', expires: entry.expires }
    })
    const primary = active('default')
    return { subscribed: bots.length > 0, bots, details, pending: pending.size,
      expires: primary ? new Date(primary.expires).toISOString() : null }
  }

  const local = createServer(async (req, res) => {
    if (!equal(req.headers.authorization, 'Bearer ' + config.localKey)) return send(res, 403, {})
    if (req.url === '/status') return send(res, 200, status())
    if (req.method !== 'POST' || req.url !== '/submit') return send(res, 404, {})
    let data
    try { data = await read(req) } catch { return send(res, 400, { error: '无效消息' }) }
    if (valid(data, fields)) data.bot_id = 'default'
    if (!valid(data, [...fields, 'bot_id']) || !botIdPattern.test(data.bot_id) || res.destroyed) {
      return send(res, 400, { error: '消息字段无效' })
    }
    const subscription = active(data.bot_id)
    if (!subscription) return send(res, 409, { error: '请先在目标 Bot 订阅 ch.message.created，bot_id=' + data.bot_id })
    const id = data.request_id
    if (pending.has(id) || completed.has(id)) return send(res, 409, { error: '重复的请求标识' })
    const hostThreadId = resolveHostThreadId(data.session_id)
    const eventData = hostThreadId ? { ...data, host_thread_id: hostThreadId } : data
    const payload = { eventId: 'evt_' + id, timestamp: new Date().toISOString(), name: eventName, data: eventData, cursor: null }
    if (Buffer.byteLength(JSON.stringify(payload)) > 262144) return send(res, 413, { error: '消息超出 256 KiB 事件限制' })
    const timer = setTimeout(() => task.finish(504, { error: '等待 ' + data.bot_id + ' 回复超时' }), config.timeoutMs)
    const streaming = req.headers.accept === 'application/x-ndjson'
    if (streaming) res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store' })
    const task = {
      streaming, botId: data.bot_id, calls: new Set(), controller: new AbortController(), subscriptionId: subscription.id,
      publish(event) {
        if (streaming && !res.destroyed && !res.writableEnded) res.write(JSON.stringify({ event }) + '\n')
      },
      finish(status, body) {
        if (!pending.delete(id)) return
        try { queue.remove(payload.eventId) }
        catch (error) { log('queue cleanup failed ' + error.code) }
        if (subscription.mode) log('queue ' + task.botId + (status === 200 ? ' answered' : ' closed'))
        clearTimeout(timer)
        task.controller.abort()
        if (res.destroyed) return
        if (streaming) res.end(JSON.stringify(body) + '\n')
        else send(res, status, body)
      }
    }
    pending.set(id, task)
    res.once('close', () => task.finish(499, {}))
    if (['poll', 'push', 'stream'].includes(subscription.mode)) {
      try {
        const seq = queue.enqueue(data.bot_id, payload, Date.now() + config.timeoutMs)
        if (seq === null) task.finish(503, { error: 'Bot 事件队列已满，请稍后重试' })
        else log('queue ' + task.botId + ' queued')
      } catch { task.finish(500, { error: '消息入队失败' }) }
    } else {
      dispatch(task, payload).catch(() => task.finish(502, { error: '投递已中断' }))
    }
  })
  // Only the process that actually owns the submit socket may clear stale turns.
  local.once('listening', () => {
    try { queue.abandonLeftovers(log) }
    catch (error) { log('queue reset failed ' + error.code) }
  })
  return { mcp, local, status }
}

if (import.meta.main) {
  const directory = process.env.CH_DOT_DIRECTORY || root
  const config = readConfig(directory)
  const { local, mcp } = createBridge(directory, config)
  local.listen(config.localPort, '127.0.0.1')
  mcp.listen(config.mcpPort, '127.0.0.1')
}
