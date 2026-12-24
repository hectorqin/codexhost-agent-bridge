import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { botIdPattern, readConfig, root, submit } from './bridge-client.mjs'

const { id: harnessId, name: agentName } = JSON.parse(readFileSync(new URL('./manifest.json', import.meta.url), 'utf8'))
const museCatalog = {
  models: [{ ref: { id: 'muse' }, label: 'Muse' }], defaultModel: { id: 'muse' }, thinkingOptions: []
}
const isMuse = harnessId === 'muse' || harnessId.startsWith('muse-')
const capabilities = {
  configuration: { selectModel: !isMuse, selectThinkingOption: !isMuse, selectPermissionMode: false, permissionModeScope: 'live' },
  history: { fork: false, forkAcrossCwd: false, rollbackLastTurn: false }
}
const ok = value => ({ ok: true, value })
const fail = (code, message, retryable = false) => ({ ok: false, error: { code, message, retryable } })

function select(catalog, nativeRef, model, effort) {
  const choice = catalog.models.find(entry => entry.ref.id === model?.id)
  const allowed = choice?.supportedThinkingOptionIds ?? catalog.thinkingOptions.map(option => option.id)
  if (!choice || (allowed.length ? !allowed.includes(effort) : effort != null)) throw new Error(agentName + ' 模型或思考等级无效')
  return {
    nativeRef, effectiveModel: choice.ref, resolvedModelLabel: choice.label,
    ...(effort != null && { effectiveThinkingOptionId: effort }),
    availableThinkingOptions: catalog.thinkingOptions.filter(option => allowed.includes(option.id))
  }
}

function historyFile(directory, ref) {
  if (ref?.harnessId !== harnessId || !/^[a-f0-9-]{36}$/.test(ref.nativeSessionId)) throw new Error('无效的 Bot 会话')
  return join(directory, ref.nativeSessionId + '.json')
}

function save(file, snapshot) {
  const temp = file + '.' + randomUUID() + '.tmp'
  writeFileSync(temp, JSON.stringify(snapshot), { mode: 0o600 })
  renameSync(temp, file)
}

export function createHarnessAdapter({ environment = {} } = {}) {
  const directory = environment.CH_DOT_DIRECTORY || (environment.CODEXHOST_DATA_DIR
    ? join(environment.CODEXHOST_DATA_DIR, 'dot-bridge') : root)
  const config = readConfig(directory)
  const bot = config.bots?.find(entry => entry.id === harnessId)
  if (!bot && harnessId !== 'dot') throw new Error('缺少 Bot 配置 ' + harnessId)
  const catalog = isMuse ? museCatalog : bot?.catalog ?? config.catalog
  const history = join(directory, 'history', harnessId === 'dot' ? '' : harnessId)
  const fixedBot = isMuse ? harnessId : harnessId.replace(/^dot-/, '')
  const sessions = new Map()
  mkdirSync(history, { recursive: true })
  return {
    harnessId,
    async inspect() { return { status: 'ready', catalog, capabilities } },
    async readSnapshot({ nativeRef }) {
      try { return ok(JSON.parse(readFileSync(historyFile(history, nativeRef), 'utf8'))) }
      catch (error) { return fail('sessionNotFound', error.message) }
    },
    async open(input) {
      if (!['create', 'resume'].includes(input.kind)) return fail('unsupported', agentName + ' 仅支持创建及恢复会话')
      const ref = input.kind === 'create' ? { harnessId, nativeSessionId: randomUUID(), formatVersion: 1 } : input.nativeRef
      if (sessions.has(ref.nativeSessionId)) return fail('sessionBusy', '该会话已打开', true)
      try {
        const file = historyFile(history, ref)
        const snapshot = input.kind === 'resume' ? JSON.parse(readFileSync(file, 'utf8')) : { turns: [] }
        // Sessions created before the harness was bound to its bot recorded the placeholder 'default'.
        if (snapshot.botId && snapshot.botId !== fixedBot && snapshot.botId !== 'default') throw new Error('历史会话的目标与当前 Bot 不匹配')
        snapshot.botId = fixedBot
        const model = input.model ?? snapshot.state?.effectiveModel ?? catalog.defaultModel
        const effort = input.thinkingOptionId ?? snapshot.state?.effectiveThinkingOptionId ?? catalog.defaultThinkingOptionId
        snapshot.state = select(catalog, ref, model, effort)
        save(file, snapshot)
        const session = makeSession({ ...config, catalog, bot }, file, snapshot, input.cwd, () => sessions.delete(ref.nativeSessionId))
        sessions.set(ref.nativeSessionId, session)
        return ok(session)
      } catch (error) { return fail(error.code === 'ENOENT' ? 'sessionNotFound' : 'invalidRequest', error.message) }
    },
    async close() { await Promise.all([...sessions.values()].map(session => session.close())) }
  }
}

function makeSession(config, file, snapshot, cwd, release) {
  const { catalog } = config
  const { nativeRef } = snapshot.state
  const outputs = new PassThrough({ objectMode: true })
  const emit = event => outputs.write({ kind: 'event', event })
  let active = null
  let closed = false

  function message(turn, text, phase) {
    const { turnId } = turn
    const item = { type: 'agentMessage', itemId: randomUUID(), phase, text }
    const entry = { item, outcome: { status: 'succeeded' } }
    turn.items.push(entry)
    emit({ type: 'item.started', turnId, item: { ...item, text: '' } })
    emit({ type: 'item.updated', turnId, itemId: item.itemId, update: { type: 'text.append', text } })
    emit({ type: 'item.completed', turnId, snapshot: entry })
  }

  function progress(turn, event) {
    if (turn !== active) return
    if (event.type === 'progress') return message(turn, event.text, 'commentary')
    const { turnId } = turn
    const itemId = event.callId
    if (event.type === 'tool.start') {
      const item = { type: 'mcpToolCall', itemId, server: 'AgentDock', tool: event.tool, arguments: event.args }
      const entry = { item }
      turn.calls.set(itemId, entry)
      turn.items.push(entry)
      emit({ type: 'item.started', turnId, item })
      return
    }
    const entry = turn.calls.get(itemId)
    if (!entry) return
    turn.calls.delete(itemId)
    const output = { content: [{ type: 'text', text: event.summary }] }
    entry.item = { ...entry.item, output, durationMs: event.durationMs }
    entry.outcome = event.outcome
    // CodexHost accepts MCP output on the completed snapshot only.
    emit({ type: 'item.completed', turnId, snapshot: entry })
  }

  function finish(turn, outcome, text) {
    if (turn !== active) return
    const { turnId, input, startedAtMs, requestId, items } = turn
    const nativeTurnRef = { ...nativeRef, nativeTurnKey: requestId }
    for (const callId of turn.calls.keys()) {
      progress(turn, { type: 'tool.end', callId, summary: '已停止等待，执行结果未知', outcome: { status: 'cancelled' } })
    }
    if (text) message(turn, text, 'final_answer')
    snapshot.turns.push({ nativeTurnRef, input, model: snapshot.state.effectiveModel, items, outcome,
      startedAtMs, completedAtMs: Date.now() })
    active = null
    try { save(file, snapshot) }
    catch (error) {
      outcome = { status: 'failed', error: fail('internalError', '历史写入失败 ' + error.message).error }
    }
    emit({ type: 'turn.completed', turnId, nativeTurnRef, outcome })
  }

  function cancel() {
    active.controller.abort()
    finish(active, { status: 'cancelled' })
  }

  return {
    harnessId, capabilities, outputs, initialState: snapshot.state, initialUsage: null,
    modelCatalog: () => catalog,
    async readSnapshot() { return ok(structuredClone(snapshot)) },
    async execute(command) {
      if (closed) return fail('invalidState', '会话已关闭')
      if (command.type === 'turn.cancel') {
        if (!active || command.turnId !== active.turnId) return fail('invalidRequest', '没有对应的进行中请求')
        cancel()
        return ok({ cancellationRequested: true })
      }
      if (active) return fail('sessionBusy', '正在等待 ' + agentName + ' 回复', true)
      const state = snapshot.state
      if (command.type === 'model.select' || command.type === 'thinking.select') {
        try {
          const next = select(catalog, nativeRef, command.model ?? state.effectiveModel,
            command.thinkingOptionId ?? state.effectiveThinkingOptionId)
          save(file, { ...snapshot, state: next })
          snapshot.state = next
          emit({ type: 'session.state.changed', state: next })
          return ok({ completed: true })
        } catch (error) { return fail('invalidRequest', error.message) }
      }
      if (command.type !== 'turn.start') return fail('unsupported', agentName + ' 不支持该操作')
      const { turnId, input } = command
      let text = input.map(part => part.text).join('\n')
      if (!text.trim()) return fail('invalidRequest', '请发送文字消息')
      // A session keeps its recipient across turns, model changes and restarts.
      const address = /^\s*@([a-z][a-z0-9_-]{0,47})(?:\s+|$)/iu.exec(text)
      // Muse sessions always use the muse subscription. An explicit address must name that same bot.
      const requested = address?.[1].toLowerCase()
      if (isMuse && requested && requested !== harnessId) return fail('invalidRequest', 'Muse 会话只能发送给 @' + harnessId)
      const botId = isMuse ? harnessId : requested ?? snapshot.botId ?? config.defaultBot ?? 'default'
      if (typeof botId !== 'string' || !botIdPattern.test(botId)) return fail('invalidRequest', '请使用 @muse 任务内容 的格式')
      if (harnessId === 'dot' && config.bots?.some(entry => entry.id === botId && entry.id.startsWith('muse'))) {
        return fail('invalidRequest', '请从 CH 的 Agent 列表选择 ' + botId + ' 后新建会话')
      }
      if (snapshot.botId && snapshot.botId !== botId) {
        return fail('invalidRequest', '当前会话已绑定 @' + snapshot.botId + '，请新建会话联系 @' + botId)
      }
      if (address) text = text.slice(address[0].length)
      if (!text.trim()) return fail('invalidRequest', '请在 Bot 名称后填写任务内容')
      if (!snapshot.botId) {
        try { save(file, { ...snapshot, botId }) }
        catch (error) { return fail('internalError', error.message) }
        snapshot.botId = botId
      }
      const turn = { turnId, input, startedAtMs: Date.now(), requestId: randomUUID(),
        controller: new AbortController(), items: [], calls: new Map() }
      active = turn
      emit({ type: 'turn.started', turnId })
      const signal = turn.controller.signal
      const reply = submit(config, {
        request_id: turn.requestId, session_id: nativeRef.nativeSessionId, bot_id: botId, cwd, text,
        model: state.effectiveModel.id, thinking: state.effectiveThinkingOptionId ?? 'auto'
      }, signal, event => progress(turn, event))
      reply.then(
        reply => finish(turn, { status: 'succeeded' }, reply),
        error => finish(turn, { status: 'failed', error: fail('unavailable', error.message, true).error })
      )
      return ok({ turnId })
    },
    async close() {
      if (closed) return
      closed = true
      if (active) cancel()
      outputs.end()
      release()
    }
  }
}
