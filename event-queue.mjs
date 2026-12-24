import { EventEmitter } from 'node:events'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'

// Durable queue behind poll and stream subscriptions. An event stays until its CH turn closes,
// the consumer acknowledges its cursor, or its deadline passes.
export function createEventQueue(file, maxEvents = 1000) {
  const state = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { nextSeq: 1, acked: {}, events: [] }
  const emitter = new EventEmitter()
  emitter.setMaxListeners(0)

  function save() {
    writeFileSync(file + '.tmp', JSON.stringify(state), { mode: 0o600 })
    renameSync(file + '.tmp', file)
  }

  function sweep(now) {
    const before = state.events.length
    state.events = state.events.filter(event => event.deadline > now)
    return state.events.length !== before
  }

  function subscribe(botId, listener) {
    const key = 'bot:' + botId
    emitter.on(key, listener)
    return () => emitter.off(key, listener)
  }

  function waitFor(botId, ms) {
    return new Promise(resolve => {
      const stop = subscribe(botId, () => { clearTimeout(timer); stop(); resolve() })
      const timer = setTimeout(() => { stop(); resolve() }, ms)
    })
  }

  return {
    subscribe,
    waitFor,
    // A CH turn cannot outlive the bridge process, so events left by an earlier run have nobody to answer them.
    abandonLeftovers(log) {
      if (!state.events.length) return
      log('abandoned ' + state.events.length + ' queued event(s) from an earlier bridge run: ' + state.events.map(event => event.eventId).join(','))
      state.events = []
      save()
    },
    enqueue(botId, payload, deadline) {
      sweep(Date.now())
      if (state.events.length >= maxEvents) return null
      const seq = state.nextSeq++
      state.events.push({ seq, botId, eventId: payload.eventId, payload, deadline, deliveredAt: null })
      save()
      emitter.emit('bot:' + botId)
      return seq
    },
    // Acknowledges everything up to cursor, then returns the unacknowledged events for botId.
    read(botId, cursor, limit = 50) {
      const now = Date.now()
      let changed = sweep(now)
      if (cursor !== null && cursor > (state.acked[botId] ?? 0)) {
        state.acked[botId] = cursor
        state.events = state.events.filter(event => event.botId !== botId || event.seq > cursor)
        changed = true
      }
      const items = state.events.filter(event => event.botId === botId).slice(0, limit)
      for (const event of items) {
        if (event.deliveredAt === null) { event.deliveredAt = now; changed = true }
      }
      if (changed) save()
      return items
    },
    // The CH turn has closed, so this event must never reach a consumer again.
    remove(eventId) {
      const before = state.events.length
      state.events = state.events.filter(event => event.eventId !== eventId)
      if (state.events.length !== before) save()
    }
  }
}
