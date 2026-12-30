import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { BotValidationError, install, loadSettings, recipient } from '../install.mjs'

const root = new URL('../', import.meta.url)
const manifest = JSON.parse(readFileSync(new URL('manifest.json', root), 'utf8'))
assert.equal(manifest.id, 'agent-bridge')
assert.equal(manifest.manifestVersion, 2)
assert.ok(typeof manifest.author === 'string' && manifest.author.trim(), 'The registry requires a non-empty author')
assert.ok(readFileSync(new URL(manifest.page.style, root), 'utf8').trim())

const page = await import(new URL(manifest.page.entry, root))
const backend = await import(new URL(manifest.backend.entry, root))
assert.equal(typeof page.mount, 'function')
assert.equal(typeof backend.activate, 'function')

const template = new URL('dot/', root)
const harness = JSON.parse(readFileSync(new URL('manifest.json', template), 'utf8'))
assert.equal(harness.manifestVersion, 1)
const adapter = await import(new URL(harness.entry, template))
assert.equal(typeof adapter.createHarnessAdapter, 'function')
console.log('Loaded Agent Bridge', manifest.version, 'and Harness template')

const data = mkdtempSync(join(tmpdir(), 'agent-bridge-bots-'))
try {
  const directory = join(data, 'dot-bridge')
  const plugins = join(data, 'plugins')
  const original = install(directory, plugins)
  const bots = [...original, { id: 'mydot', name: 'MyDot · ChatGPT' }, { id: 'dot-work', name: 'Work' }]
  install(directory, plugins, bots)
  assert.deepEqual(loadSettings(directory).bots, bots)
  assert.deepEqual(JSON.parse(readFileSync(join(plugins, 'enabled.json'))).enabled, bots.map(bot => bot.id))
  for (const [id, botId] of [['dot', 'dot'], ['muse', 'muse'], ['mydot', 'mydot'], ['dot-work', 'work']]) {
    const module = await import(pathToFileURL(join(plugins, id, 'plugin.mjs')))
    const harness = module.createHarnessAdapter({ environment: { CH_DOT_DIRECTORY: directory } })
    const opened = await harness.open({ kind: 'create', cwd: data })
    assert.ok(opened.ok)
    assert.equal(recipient(id), botId)
    assert.equal((await opened.value.readSnapshot()).value.botId, botId)
    await harness.close()
  }
  for (const [id, code] of [['mydot', 'duplicate'], ['dot-mydot', 'recipient'], ['codex', 'reserved'],
    ['con', 'reserved'], ['../bad', 'id'], ['dot-1', 'id'], ['a__b', 'id']]) {
    assert.throws(() => install(directory, plugins, [...bots, { id, name: 'Invalid' }]),
      error => error instanceof BotValidationError && error.issue.code === code && error.issue.row === 5)
    assert.deepEqual(loadSettings(directory).bots, bots)
  }
  console.log('Custom Bot sync, recipient mapping and collision checks passed')
} finally {
  rmSync(data, { recursive: true, force: true })
}
