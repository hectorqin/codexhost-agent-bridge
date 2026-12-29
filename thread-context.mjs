import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function readThread(file) {
  const text = readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
  const thread = JSON.parse(text)
  if (!uuidPattern.test(thread?.hostThreadId) || !uuidPattern.test(thread?.nativeSessionRef?.nativeSessionId)) return null
  return thread
}

// CodexHost events carry the Bot's native session ID. Delegation needs the
// corresponding CodexHost host thread ID so the child attaches to that thread.
export function createThreadResolver(threadsDirectory) {
  const byNativeSession = new Map()

  function cache(thread, file) {
    byNativeSession.set(thread.nativeSessionRef.nativeSessionId, { hostThreadId: thread.hostThreadId, file })
  }

  function cached(sessionId) {
    const entry = byNativeSession.get(sessionId)
    if (!entry) return null
    try {
      const thread = readThread(entry.file)
      if (thread?.hostThreadId === entry.hostThreadId &&
          thread.nativeSessionRef.nativeSessionId === sessionId) return entry.hostThreadId
    } catch {}
    byNativeSession.delete(sessionId)
    return null
  }

  function scan(sessionId) {
    let files
    try { files = readdirSync(threadsDirectory).filter(name => name.endsWith('.json')) }
    catch { return null }
    let found = null
    for (const name of files) {
      const file = join(threadsDirectory, name)
      try {
        const thread = readThread(file)
        if (!thread) continue
        const nativeSessionId = thread.nativeSessionRef.nativeSessionId
        if (!byNativeSession.has(nativeSessionId)) cache(thread, file)
        if (nativeSessionId !== sessionId) continue
        if (!found || (thread.updatedAt ?? '') > (found.updatedAt ?? '')) {
          found = thread
          cache(thread, file)
        }
      } catch {}
    }
    return found?.hostThreadId ?? null
  }

  return function resolve(sessionId) {
    if (!uuidPattern.test(sessionId)) return null
    return cached(sessionId) ?? scan(sessionId)
  }
}
