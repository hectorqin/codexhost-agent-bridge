import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { randomBytes, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { root, botIdPattern } from './dot/bridge-client.mjs'

const source = import.meta.dirname
const key = () => randomBytes(32).toString('base64url')
const read = path => JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''))
const json = value => JSON.stringify(value, null, 2) + '\n'
const defaults = [{ id: 'dot', name: 'Dot · ChatGPT' }, { id: 'muse', name: 'Muse · muse.ai' }]

function write(path, data) {
  if (existsSync(path) && readFileSync(path, 'utf8') === data) return
  const temp = path + '.' + randomUUID() + '.tmp'
  writeFileSync(temp, data, { flag: 'wx', mode: 0o600 })
  renameSync(temp, path)
}

function initialConfig() {
  const levels = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']
  const models = [{ id: 'auto', label: 'Dot 自动选择' }, { id: 'gpt-6-astra', label: 'GPT-6 Astra' },
    { id: 'gpt-6-sol', label: 'GPT-6 Sol' }]
  return {
    mcpKey: key(), localKey: key(), localPort: 18767, mcpPort: 18766, agentDockPort: 18765,
    timeoutMs: 3600000,
    catalog: {
      models: models.map(({ id, label }) => ({ ref: { id }, label, supportedThinkingOptionIds: levels })),
      defaultModel: { id: 'auto' }, thinkingOptions: levels.map(id => ({ id, label: id })), defaultThinkingOptionId: 'high'
    }
  }
}

export function loadSettings(directory) {
  const settings = join(directory, 'config.json')
  if (!existsSync(settings)) {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    write(settings, json({ ...initialConfig(), bots: defaults }))
  }
  const config = read(settings)
  config.bots ??= structuredClone(defaults)
  return config
}

export function recipient(id) {
  return id.replace(/^dot-/, '')
}

export function install(directory, plugins, bots) {
  const config = loadSettings(directory)
  if (bots) {
    if (!Array.isArray(bots) || bots.length > 128) throw new Error('Bot 列表无效')
    config.bots = bots.map(({ id, name }) => ({ ...config.bots.find(b => b.id === id), id, name }))
  }
  const enabledPath = join(plugins, 'enabled.json')
  const enabled = existsSync(enabledPath) ? read(enabledPath) : { version: 1, enabled: [] }
  if (enabled.version !== 1 || !Array.isArray(enabled.enabled)) throw new Error('CH enabled.json 格式无效')
  const template = read(join(source, 'dot', 'manifest.json'))
  const marker = '.ch-bot'
  function owned(id) {
    const dir = join(plugins, id)
    const file = join(dir, marker)
    return existsSync(file) && !lstatSync(dir).isSymbolicLink() && readFileSync(file, 'utf8').trim() === 'ch-dot-bridge'
  }
  const ids = new Set()
  const recipients = new Set()
  for (const { id, name } of config.bots) {
    if (typeof id !== 'string' || !botIdPattern.test(id) || !/^(?:dot|muse)(?:-[a-z][a-z0-9_-]*)?$/.test(id) ||
        /[-_]{2}|[-_]$/.test(id) || ids.has(id) || typeof name !== 'string' || !name.trim() || name.length > 128) {
      throw new Error('Bot 名称无效或 ID 重复 ' + id)
    }
    if (recipients.has(recipient(id))) throw new Error('重复的 bot_id ' + recipient(id))
    recipients.add(recipient(id))
    if (existsSync(join(plugins, id)) && !owned(id)) {
      throw new Error('CH 插件目录已被占用 ' + id)
    }
    ids.add(id)
  }
  const previous = enabled.enabled.filter(id => typeof id === 'string' && botIdPattern.test(id) && owned(id))
  const keep = enabled.enabled.filter(id => !previous.includes(id))
  const next = [...new Set([...keep, ...ids])]
  if (next.length > 128) throw new Error('CH 插件数量超过 128')
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  mkdirSync(plugins, { recursive: true })
  for (const { id, name } of config.bots) {
    const dest = join(plugins, id)
    mkdirSync(dest, { recursive: true })
    write(join(dest, marker), 'ch-dot-bridge\n')
    for (const file of ['plugin.mjs', 'bridge-client.mjs']) {
      write(join(dest, file), readFileSync(join(source, 'dot', file), 'utf8'))
    }
    const links = id.startsWith('muse') ? { documentation: 'https://muse.ai/' } : template.links
    write(join(dest, 'manifest.json'), json({ ...template, id, name, links }))
  }
  write(join(directory, 'config.json'), json(config))
  write(enabledPath, json({ ...enabled, enabled: next }))
  return config.bots.map(({ id, name }) => ({ id, name }))
}

if (import.meta.main) {
  const data = process.env.CODEXHOST_DATA_DIR || join(homedir(), '.codexhost')
  const plugins = process.env.CODEXHOST_PLUGIN_DIRECTORY || join(data, 'plugins')
  const directory = process.env.CH_DOT_DIRECTORY || root
  console.table(install(directory, plugins))
  console.log('Bot 配置', join(directory, 'config.json'))
  console.log('插件目录', plugins)
}
