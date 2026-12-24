import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { existsSync } from 'node:fs'

const run = promisify(execFile)
const windowsCli = 'C:/Program Files/Tailscale/tailscale.exe'
const cli = process.platform === 'win32' && existsSync(windowsCli) ? windowsCli : 'tailscale'

async function tailscale(...args) {
  const { stdout } = await run(cli, args, { windowsHide: true, timeout: 3000, maxBuffer: 4194304 })
  return stdout
}

export async function probe(port) {
  const base = 'http://127.0.0.1:' + port
  const options = { redirect: 'error', signal: AbortSignal.timeout(1800) }
  try {
    const ping = await fetch(base + '/mcp', { ...options, method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'ping', id: 1 }) })
    await ping.body?.cancel()
    if (ping.status !== 401) return { state: 'unprotected' }
    const challenge = ping.headers.get('www-authenticate') ?? ''
    if (!challenge.includes('resource_metadata')) return { state: 'bearer' }
    const metadata = async path => (await fetch(base + '/.well-known/' + path, options)).json()
    const [resource, server] = await Promise.all([metadata('oauth-protected-resource/mcp'), metadata('oauth-authorization-server')])
    const origin = new URL(resource.resource).origin
    if (origin.startsWith('https://') && origin + '/mcp' === resource.resource && server.issuer === origin &&
        resource.authorization_servers?.includes(origin) && server.registration_endpoint === origin + '/register' &&
        server.authorization_endpoint === origin + '/oauth/authorize' && server.token_endpoint === origin + '/oauth/token' &&
        challenge.includes(origin + '/.well-known/oauth-protected-resource/mcp')) return { state: 'oauth', origin }
    return { state: 'metadata' }
  } catch { return { state: 'offline' } }
}

// Funnel strips a matching prefix. Include the path in each OAuth target as well.
export function routes(config) {
  const paths = ['/.well-known/oauth-protected-resource', '/.well-known/oauth-authorization-server', '/oauth', '/register']
  return Object.fromEntries([
    ...paths.map(path => [path, 'http://127.0.0.1:' + config.agentDockPort + path]),
    ['/', 'http://127.0.0.1:' + config.mcpPort]
  ])
}

export async function network(config) {
  const dock = await probe(config.agentDockPort)
  try {
    const status = JSON.parse(await tailscale('status', '--json'))
    const dns = status.Self?.DNSName?.replace(/\.$/, '')
    if (status.BackendState !== 'Running' || !/^[a-z0-9.-]+\.ts\.net$/i.test(dns)) return { dock, state: 'login' }
    const origin = 'https://' + dns
    const address = dns + ':443'
    const settings = JSON.parse(await tailscale('serve', 'status', '--json')) ?? {}
    const foreground = Object.values(settings.Foreground ?? {}).find(item => item.TCP?.['443'])
    const current = foreground ?? settings
    const handlers = current.Web?.[address]?.Handlers ?? {}
    const expected = routes(config)
    const conflict = Object.entries(handlers).some(([path, rule]) => rule.Proxy !== expected[path])
    const missing = Object.keys(expected).filter(path => !handlers[path])
    const ready = !missing.length && current.AllowFunnel?.[address] === true && current.TCP?.['443']?.HTTPS === true
    const blocked = conflict || foreground || (settings.TCP?.['443'] && !current.AllowFunnel?.[address])
    const state = ready && !conflict ? 'online' : blocked ? 'conflict' : 'incomplete'
    return { dock, origin, state, missing, matches: dock.origin === origin }
  } catch (error) { return { dock, state: error.code === 'ENOENT' ? 'missing' : 'unknown' } }
}

export async function configureFunnel(config) {
  const info = await network(config)
  if (info.state === 'online') return
  if (info.state !== 'incomplete' || !info.matches || info.dock.state !== 'oauth') {
    throw new Error('请检查 Tailscale、AgentDock OAuth 域名和 443 路由')
  }
  const targets = routes(config)
  for (const path of info.missing) {
    const args = path === '/' ? [] : ['--set-path', path]
    try { await tailscale('funnel', '--bg', '--https=443', ...args, targets[path]) }
    catch { throw new Error('Funnel 配置中断，请检查 Tailscale 权限并刷新后重试 ' + path) }
  }
  if ((await network(config)).state !== 'online') throw new Error('Funnel 路由检查失败')
}
