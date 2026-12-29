import { once } from 'node:events'
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync } from 'node:fs'
import { setGlobalProxyFromEnv } from 'node:http'
import { join, resolve } from 'node:path'
import { createBridge } from './bridge.mjs'
import { BotValidationError, install, loadSettings, validateBots } from './install.mjs'
import { isMuseId, recipient } from './dot/bridge-client.mjs'
import { configureFunnel, network } from './network.mjs'
import { dockInstalled, findCloudflared, installAgentDock, installCloudflared, startAgentDock, startQuickTunnel, stopChild, waitForDock } from './provision.mjs'
import { probe } from './network.mjs'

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
  const stored = settings.values ?? settings
  let proxyPort = stored.proxyPort ?? 0
  if (!Number.isInteger(proxyPort) || proxyPort < 0 || proxyPort > 65535) proxyPort = 0
  let channel = ['funnel', 'cf-quick', 'cf-named'].includes(stored.channel) ? stored.channel : 'funnel'
  let namedOrigin = typeof stored.namedOrigin === 'string' ? stored.namedOrigin : ''
  // The public self-check fetches the tunnel domain from this machine. A funnel domain
  // resolves to a local Tailscale address the HTTP proxy cannot reach, so bypass the proxy.
  let noProxy = '127.0.0.1,localhost'
  async function saveChannel() {
    // Only schema-declared keys may be written; an empty optional string is omitted.
    await ctx.writeSettings({ proxyPort, channel, ...(namedOrigin ? { namedOrigin } : {}) })
  }
  function applyProxy(port) {
    restoreProxy?.()
    if (port) {
      process.env.HTTPS_PROXY = 'http://127.0.0.1:' + port
      restoreProxy = setGlobalProxyFromEnv({ HTTPS_PROXY: process.env.HTTPS_PROXY, NO_PROXY: noProxy })
    } else {
      delete process.env.HTTPS_PROXY
      restoreProxy = null
    }
  }
  applyProxy(proxyPort)
  function bypassProxy(origin) {
    if (!origin) return
    const host = new URL(origin).hostname
    if (noProxy.split(',').includes(host)) return
    noProxy += ',' + host
    if (proxyPort) applyProxy(proxyPort)
  }

  // ---- Managed AgentDock: only started when nothing answers on its port ----
  let dockChild = null
  let dockError = null
  async function publicOrigin() {
    if (channel === 'cf-named') return namedOrigin || null
    if (channel === 'cf-quick') return quick?.origin ?? null
    try {
      const { execFile } = await import('node:child_process')
      const { promisify } = await import('node:util')
      const cli = existsSync('C:/Program Files/Tailscale/tailscale.exe') ? 'C:/Program Files/Tailscale/tailscale.exe' : 'tailscale'
      const { stdout } = await promisify(execFile)(cli, ['status', '--json'], { windowsHide: true, timeout: 3000 })
      const dns = JSON.parse(stdout).Self?.DNSName?.replace(/\.$/, '')
      const origin = dns ? 'https://' + dns : null
      bypassProxy(origin)
      return origin
    } catch { return null }
  }
  async function ensureDock() {
    if (dockChild && dockChild.exitCode === null) return
    dockChild = null
    const state = await probe(config.agentDockPort)
    if (state.state !== 'offline') return
    if (!dockInstalled(directory)) return
    const origin = await publicOrigin()
    if (!origin) { dockError = '等待公网域名就绪后再启动 AgentDock'; return }
    try {
      dockChild = startAgentDock(directory, config, origin)
      dockChild.on('exit', () => { dockChild = null })
      await waitForDock(config.agentDockPort, dockChild)
      dockError = null
    } catch (error) {
      await stopChild(dockChild)
      dockChild = null
      dockError = error.message
    }
  }

  // ---- Cloudflare quick tunnel ----
  let quick = null
  let tunnelError = null
  async function ensureQuickTunnel() {
    if (channel !== 'cf-quick' || quick) return
    let binary = findCloudflared(ctx.dataDir)
    if (!binary) binary = await installCloudflared(ctx.dataDir)
    const tunnel = startQuickTunnel(binary, config.mcpPort)
    quick = { child: tunnel.child, origin: null }
    tunnel.child.on('exit', () => { if (quick?.child === tunnel.child) quick = null })
    try {
      quick.origin = await tunnel.origin
      bypassProxy(quick.origin)
      tunnelError = null
    } catch (error) {
      await stopChild(tunnel.child)
      quick = null
      tunnelError = error.message
    }
  }
  async function stopQuickTunnel() {
    if (!quick) return
    await stopChild(quick.child)
    quick = null
  }

  async function dockInfo() {
    const state = await probe(config.agentDockPort)
    return { state: state.state, origin: state.origin ?? null, managed: !!dockChild,
      installed: dockInstalled(directory), error: dockError }
  }

  async function start() {
    if (disposed || managed) return
    running = true
    lastError = null
    clearTimeout(retry)
    let servers
    try {
      if (await standalone(config)) return
      servers = createBridge(directory, { ...config, codexhostDataDir: data })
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
      return { id, name, botId, isMuse: isMuseId(id), synced: enabled.includes(id) && existsSync(join(plugins, id, '.ch-bot')),
        mode: sub?.mode ?? null, expires: sub?.expires ?? null }
    })
    return { bots, pending: state?.pending ?? 0, proxyPort, error: lastError,
      state: managed ? 'running' : state ? 'external' : 'stopped',
      mcpPort: config.mcpPort, localPort: config.localPort, agentDockPort: config.agentDockPort,
      channel, namedOrigin, dock: await dockInfo(),
      tunnel: { state: channel === 'cf-quick' ? (quick?.origin ? 'online' : tunnelError ? 'error' : 'starting') : null,
        origin: quick?.origin ?? null, error: tunnelError, cloudflared: !!findCloudflared(ctx.dataDir) } }
  })
  ctx.handle('activity', () => recentActivity(directory))
  ctx.handle('network', () => network(config))
  handle('sync', async ({ bots }) => {
    try {
      const entries = bots === undefined ? loadSettings(directory).bots : bots
      validateBots(entries)
      // Bundled Harnesses live outside the user plugin directory.
      if (ctx.harnesses?.describe) {
        for (const [index, { id }] of entries.entries()) {
          if (!existsSync(join(plugins, id)) && await ctx.harnesses.describe(id)) {
            throw new BotValidationError('occupied', index + 1, id)
          }
        }
      }
      return install(directory, plugins, bots)
    } catch (error) {
      // CH replaces thrown backend errors with a generic message.
      if (error instanceof BotValidationError) return { issue: error.issue }
      throw error
    }
  })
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
    proxyPort = port
    await saveChannel()
    applyProxy(port)
    return true
  })
  handle('funnel', async () => {
    if (!managed && !await standalone(config)) throw new Error('请先启动桥接')
    await configureFunnel(config)
    return true
  })
  handle('dock', async ({ action }) => {
    if (action === 'install') {
      const state = await probe(config.agentDockPort)
      if (state.state !== 'offline') throw new Error('AgentDock 已在运行，直接复用')
      await installAgentDock(directory)
      await ensureDock()
      if (dockError) throw new Error(dockError)
      return true
    }
    if (action === 'restart') {
      if (!dockChild) throw new Error('AgentDock 由外部管理，请在其管理器中重启')
      await stopChild(dockChild)
      dockChild = null
      await ensureDock()
      if (dockError) throw new Error(dockError)
      return true
    }
    throw new Error('Invalid action')
  })
  handle('channel', async ({ channel: next, origin }) => {
    if (!['funnel', 'cf-quick', 'cf-named'].includes(next)) throw new Error('Invalid channel')
    if (next === 'cf-named') {
      const url = new URL(origin ?? '')
      if (url.protocol !== 'https:' || url.pathname !== '/' || url.search || url.hash || url.username) throw new Error('请填写 https:// 开头的域名，不带路径')
      namedOrigin = url.origin
      bypassProxy(namedOrigin)
    }
    const dock = await dockInfo()
    if (dock.state !== 'offline' && !dock.managed && next !== channel) {
      throw new Error('AgentDock 由外部管理。请先在其配置中将 AGENTDOCK_SERVER_URL 改为新公网域名并重启，再切换通道')
    }
    if (next !== 'cf-quick') await stopQuickTunnel()
    if (dock.managed) { await stopChild(dockChild); dockChild = null }
    channel = next
    await saveChannel()
    if (channel === 'cf-quick') await ensureQuickTunnel()
    await ensureDock()
    return true
  })
  ctx.handle('public', async () => {
    const origin = await publicOrigin()
    if (!origin) return { state: 'pending' }
    try {
      const response = await fetch(origin + '/.well-known/oauth-protected-resource/mcp', { redirect: 'error', signal: AbortSignal.timeout(8000) })
      const metadata = await response.json()
      return { state: metadata.resource === origin + '/mcp' ? 'online' : 'mismatch', origin }
    } catch { return { state: 'unreachable', origin } }
  })
  await start()
  await ensureDock()
  if (channel === 'cf-quick') await ensureQuickTunnel().then(() => ensureDock())
  return async () => {
    disposed = true
    await pending
    await stop()
    await stopQuickTunnel()
    await stopChild(dockChild)
    restoreProxy?.()
  }
}
