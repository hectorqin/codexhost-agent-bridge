import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const root = new URL('../', import.meta.url)
const manifest = JSON.parse(readFileSync(new URL('manifest.json', root), 'utf8'))
assert.equal(manifest.id, 'agent-bridge')
assert.equal(manifest.manifestVersion, 2)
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
