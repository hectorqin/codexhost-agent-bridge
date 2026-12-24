import { once } from 'node:events'
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync } from 'node:fs'
import { setGlobalProxyFromEnv } from 'node:http'
import { join, resolve } from 'node:path'
import { createBridge } from './bridge.mjs'
import { install, loadSettings, recipient } from './install.mjs'
import { configureFunnel, network } from './network.mjs'

function recentActivity(directory) {
  const file = join(directory, 'bridge.log')
  if (!existsSync(file)) return []
  const fd = openSync(file, 'r')
  try {
    const size = fstatSync(fd).size
    const data = Buffer.alloc(Math.min(size, 65536))
    readSync(fd, data, 0, data.length, size - data.length)
    const entries = []
    for (const line of data.toString().split(/\r?\n/)) {
      // Legacy logs may contain webhook bodies or upstream diagnostics. Return only recognized fields.
      const match = /^(\d{4}-\d\d-\d\dT[\d:.]+Z) (?:evt_\S+ bot=([a-z0-9_-]+) (callback HTTP \d{3}|delivery error|gave up)|AgentDock (?:call )?([\w.-]+) (keys=|HTTP \d{3} (?:succeeded|failed)|failed HTTP \d{3})|queue ([a-z0-9_-]+) (queued|answered|closed))/.exec(line)
      if (match) entries.push({ time: match[1], target: match[2] ?? match[4] ?? match[6],
        event: match[5] === 'keys=' ? 'tools/call' : match[3] ?? match[5] ?? match[7] })
    }
    return entries.slice(-40).reverse()
  } finally { closeSync(fd) }
}

async function listen(server, port) {
  server.listen(port, '127.0.0.1')
  await once(server, 'listening')
}

async function close(servers) {
  if (!servers) return
  await Promise.all([servers.local, servers.mcp].map(server => new Promise(done => {
    server.close(done)
    server.closeAllConnections()
  })))
}

async function standalone(config) {
  try {
    const response = await fetch('http://127.0.0.1:' + config.localPort + '/status', {
      signal: AbortSignal.timeout(900), redirect: 'error', headers: { authorization: 'Bearer ' + config.localKey }
    })
    if (!response.ok) return null
    const status = await response.json()
    return Array.isArray(status.bots) && Number.isInteger(status.pending) ? status : null
  } catch { return null }
}

function subscriptions(directory, status) {
  if (!status) return []
  if (status.details) return status.details
  const file = join(directory, 'subscription.json')
  if (!existsSync(file)) return []
  const stored = JSON.parse(readFileSync(file, 'utf8'))
  return (stored.subscriptions ?? [stored]).filter(s => status.bots.includes(s.botId ?? 'default'))
    .map(s => ({ botId: s.botId ?? 'default', mode: s.mode ?? 'webhook', expires: s.expires }))
}

export async function activate(ctx) {
  const data = resolve(ctx.dataDir, '..', '..')
  const directory = join(data, 'dot-bridge')
  const plugins = join(data, 'plugins')
  const config = loadSettings(directory)
  config.agentDockPort ??= 18765
  const ports = [config.localPort, config.mcpPort, config.agentDockPort]
  if (new Set(ports).size !== 3 || !ports.every(p => Number.isInteger(p) && p > 0 && p <= 65535) ||
      !config.localKey || !config.mcpKey) throw new Error('Invalid dot-bridge configuration')
  let managed, retry, lastError, restoreProxy
  let disposed = false
  let running = false
  let pending = Promise.resolve()
  const serialize = fn => {
    const operation = pending.then(fn)
    pending = operation.catch(() => {})
    return operation
  }
  const settings = await ctx.readSettings()
  let proxyPort = (settings.values ?? settings).proxyPort ?? 0
  if (!Number.isInteger(proxyPort) || proxyPort < 0 || proxyPort > 65535) proxyPort = 0
  function applyProxy(port) {
    restoreProxy?.()
    if (port) {
      process.env.HTTPS_PROXY = 'http://127.0.0.1:' + port
      restoreProxy = setGlobalProxyFromEnv({ HTTPS_PROXY: process.env.HTTPS_PROXY, NO_PROXY: '127.0.0.1,localhost' })
    } else {
      delete process.env.HTTPS_PROXY
      restoreProxy = null
    }
  }
  applyProxy(proxyPort)

  async function start() {
    if (disposed || managed) return
    running = true
    lastError = null
    clearTimeout(retry)
    let servers
    try {
      if (await standalone(config)) return
      servers = createBridge(directory, config)
      await listen(servers.mcp, config.mcpPort)
      await listen(servers.local, config.localPort)
      managed = servers
    } catch (error) {
      await close(servers)
      lastError = error.code ?? 'START_FAILED'
    } finally {
      // A pre-existing standalone bridge owns its own turns. Take over only after it exits.
      if (!managed && running && !disposed) retry = setTimeout(() => serialize(start), 10000)
    }
  }
  async function stop() {
    running = false
    clearTimeout(retry)
    await close(managed)
    managed = null
  }
  function handle(method, action) {
    ctx.handle(method, params => serialize(async () => {
      if (disposed) throw new Error('Agent Bridge is closing')
      return action(params ?? {})
    }))
  }
  handle('snapshot', async () => {
    const state = managed?.status() ?? await standalone(config)
    const active = subscriptions(directory, state)
    const enabledPath = join(plugins, 'enabled.json')
    const enabled = existsSync(enabledPath) ? JSON.parse(readFileSync(enabledPath, 'utf8').replace(/^\uFEFF/, '')).enabled : []
    const bots = loadSettings(directory).bots.map(({ id, name }) => {
      const botId = recipient(id)
      const sub = active.find(s => s.botId === botId)
      return { id, name, botId, synced: enabled.includes(id) && existsSync(join(plugins, id, '.ch-bot')),
        mode: sub?.mode ?? null, expires: sub?.expires ?? null }
    })
    return { bots, pending: state?.pending ?? 0, proxyPort, error: lastError,
      state: managed ? 'running' : state ? 'external' : 'stopped',
      mcpPort: config.mcpPort, localPort: config.localPort, agentDockPort: config.agentDockPort }
  })
  ctx.handle('activity', () => recentActivity(directory))
  ctx.handle('network', () => network(config))
  handle('sync', ({ bots }) => install(directory, plugins, bots))
  handle('service', async ({ action }) => {
    if (!['start','stop','restart'].includes(action)) throw new Error('Invalid action')
    if (action !== 'start') {
      if (!managed) throw new Error('请先关闭独立运行的桥接')
      if (managed.status().pending) throw new Error('还有回合正在等待回复')
      await stop()
    }
    if (action !== 'stop') await start()
    return true
  })
  handle('proxy', async ({ port }) => {
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid port')
    await ctx.writeSettings({ proxyPort: port })
    applyProxy(port)
    proxyPort = port
    return true
  })
  handle('funnel', async () => {
    if (!managed && !await standalone(config)) throw new Error('请先启动桥接')
    await configureFunnel(config)
    return true
  })
  await start()
  return async () => {
    disposed = true
    await pending
    await stop()
    restoreProxy?.()
  }
}
