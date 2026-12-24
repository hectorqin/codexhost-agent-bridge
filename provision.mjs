import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { probe } from './network.mjs'

// Downloads and child processes follow the same explicit local proxy as webhook delivery.
function httpGet(url, { signal, headers } = {}) {
  const target = new URL(url)
  const proxy = process.env.HTTPS_PROXY
  const options = proxy
    ? { method: 'GET', protocol: 'http:', hostname: '127.0.0.1', port: new URL(proxy).port, path: url, headers: { host: target.host, ...headers }, signal }
    : { method: 'GET', headers, signal }
  const send = proxy ? httpRequest : target.protocol === 'https:' ? httpsRequest : httpRequest
  return new Promise((resolve, reject) => {
    const req = send(proxy ? options : target, resolve)
    req.on('error', reject)
    req.end()
  })
}

async function download(url, destination, signal) {
  for (let hop = 0; hop < 6; hop++) {
    const response = await httpGet(url, { signal })
    if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
      response.resume()
      url = new URL(response.headers.location, url).href
      continue
    }
    if (response.statusCode !== 200) { response.resume(); throw new Error('下载失败 HTTP ' + response.statusCode) }
    await pipeline(response, createWriteStream(destination, { mode: 0o600 }), { signal })
    return
  }
  throw new Error('下载重定向次数过多')
}

async function text(url, signal) {
  const response = await httpGet(url, { signal })
  if (response.statusCode !== 200) { response.resume(); throw new Error('HTTP ' + response.statusCode) }
  let body = ''
  response.setEncoding('utf8')
  for await (const chunk of response) {
    body += chunk
    if (body.length > 65536) throw new Error('响应过大')
  }
  return body
}

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

function writeAtomic(file, data) {
  const temp = file + '.tmp'
  writeFileSync(temp, data, { mode: 0o600 })
  renameSync(temp, file)
}

// ---- Managed AgentDock ----

export function dockStatus(directory, port) {
  return probe(port)
}

export function dockInstalled(directory) {
  return existsSync(join(directory, 'agentdock', 'agentdock.exe')) && existsSync(join(directory, 'agentdock.json'))
}

export async function installAgentDock(directory, signal = AbortSignal.timeout(600000)) {
  const home = join(directory, 'agentdock')
  mkdirSync(home, { recursive: true })
  const archive = join(home, 'agentdock.zip')
  const base = 'https://download.nexusdock.co/latest/agentdock_windows_amd64.zip'
  try {
    await download(base, archive, signal)
    const sums = await text(base + '.sha256', signal)
    const expected = sums.trim().split(/\s+/)[0]
    if (!/^[0-9a-f]{64}$/.test(expected) || sha256(archive) !== expected) throw new Error('SHA256 校验失败')
  } catch (primary) {
    // Fall back to the GitHub release when the download mirror is unreachable.
    const release = JSON.parse(await text('https://api.github.com/repos/uvwt/agentdock/releases/latest', signal))
    const asset = release.assets.find(a => a.name === 'agentdock_windows_amd64.zip')
    const sumsAsset = release.assets.find(a => a.name === 'SHA256SUMS.txt')
    if (!asset) throw primary
    await download(asset.browser_download_url, archive, signal)
    if (sumsAsset) {
      const sums = await text(sumsAsset.browser_download_url, signal)
      const line = sums.split(/\r?\n/).find(l => l.includes('agentdock_windows_amd64.zip'))
      const expected = line?.trim().split(/\s+/)[0]
      if (!/^[0-9a-f]{64}$/.test(expected ?? '') || sha256(archive) !== expected) throw new Error('SHA256 校验失败')
    } else if (!/^[0-9a-f]{64}$/.test(asset.digest?.replace(/^sha256:/, '') ?? '') || sha256(archive) !== asset.digest.slice(7)) {
      throw new Error('缺少可用的 SHA256 校验')
    }
  }
  const extract = join(home, 'extract')
  mkdirSync(extract, { recursive: true })
  await new Promise((resolve, reject) => {
    const ps = spawn('powershell.exe', ['-NoProfile', '-Command', 'Expand-Archive -LiteralPath $args[0] -DestinationPath $args[1] -Force', archive, extract], { windowsHide: true, stdio: 'ignore' })
    ps.on('error', reject)
    ps.on('exit', code => code === 0 ? resolve() : reject(new Error('解压失败')))
  })
  renameSync(join(extract, 'agentdock.exe'), join(home, 'agentdock.exe'))
  const state = { password: randomBytes(18).toString('base64url'), tokenSecret: randomBytes(32).toString('base64url') }
  writeAtomic(join(directory, 'agentdock.json'), JSON.stringify(state))
  return true
}

export function startAgentDock(directory, config, origin) {
  const home = join(directory, 'agentdock')
  const state = JSON.parse(readFileSync(join(directory, 'agentdock.json'), 'utf8'))
  const child = spawn(join(home, 'agentdock.exe'), ['--host', '127.0.0.1', '--port', String(config.agentDockPort)], {
    windowsHide: true, stdio: 'ignore', cwd: home,
    // Inherit only what Windows needs plus our explicit settings: ambient proxy or
    // AgentDock variables from the Host process must not leak into the managed instance.
    env: { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH,
      USERPROFILE: process.env.USERPROFILE, LOCALAPPDATA: process.env.LOCALAPPDATA,
      TEMP: process.env.TEMP, TMP: process.env.TMP,
      // Keep the default dir inside the managed home: the desktop runtime repair
      // stalls when it points at the whole user profile.
      AGENTDOCK_HOME: home, AGENTDOCK_DEFAULT_DIR: join(home, 'workspace'),
      AGENTDOCK_OAUTH_ENABLED: 'true', AGENTDOCK_SERVER_URL: origin,
      AGENTDOCK_OAUTH_PASSWORD: state.password, AGENTDOCK_OAUTH_TOKEN_SECRET: state.tokenSecret }
  })
  return child
}

export async function waitForDock(port, child, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error('AgentDock 进程退出，代码 ' + child.exitCode)
    const state = await probe(port)
    if (state.state === 'oauth' || state.state === 'bearer') return state
    await new Promise(done => setTimeout(done, 400))
  }
  throw new Error('AgentDock 启动超时')
}

// ---- Cloudflare tunnels ----

const cloudflaredCandidates = [
  'C:/Program Files (x86)/cloudflared/cloudflared.exe',
  'C:/Program Files/cloudflared/cloudflared.exe'
]

export function findCloudflared(directory) {
  const local = join(directory, 'cloudflared.exe')
  if (existsSync(local)) return local
  return cloudflaredCandidates.find(path => existsSync(path)) ?? null
}

export async function installCloudflared(directory, signal = AbortSignal.timeout(600000)) {
  const file = join(directory, 'cloudflared.exe')
  mkdirSync(directory, { recursive: true })
  await download('https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe', file + '.tmp', signal)
  const size = readFileSync(file + '.tmp').length
  if (size < 20 * 1024 * 1024) throw new Error('cloudflared 下载不完整')
  renameSync(file + '.tmp', file)
  return file
}

export function startQuickTunnel(binary, mcpPort) {
  const proxy = process.env.HTTPS_PROXY
  const child = spawn(binary, ['tunnel', '--no-autoupdate', '--url', 'http://127.0.0.1:' + mcpPort], {
    windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'],
    env: proxy ? { ...process.env, HTTPS_PROXY: proxy, HTTP_PROXY: proxy, NO_PROXY: '127.0.0.1,localhost' } : process.env
  })
  const origin = new Promise((resolve, reject) => {
    let buffer = ''
    let rateLimited = false
    const timer = setTimeout(() => reject(new Error('等待临时隧道域名超时')), 45000)
    child.stderr.on('data', chunk => {
      buffer += chunk
      if (buffer.includes('status 429')) rateLimited = true
      const match = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/.exec(buffer)
      if (match) { clearTimeout(timer); resolve(match[0]) }
    })
    child.on('exit', code => { clearTimeout(timer); reject(new Error(rateLimited ? 'Cloudflare 临时隧道限流（429），请稍后重试或改用其他通道' : 'cloudflared 退出，代码 ' + code)) })
    child.on('error', error => { clearTimeout(timer); reject(error) })
  })
  origin.catch(() => {})
  return { child, origin }
}

export function stopChild(child) {
  if (!child || child.exitCode !== null) return Promise.resolve()
  return new Promise(resolve => {
    child.once('exit', resolve)
    child.kill()
    setTimeout(() => { if (child.exitCode === null) child.kill('SIGKILL'); resolve() }, 3000).unref()
  })
}
