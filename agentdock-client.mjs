import { request } from 'node:http'

const protocolVersion = '2025-06-18'

// Headers that describe this HTTP hop or the MCP session stay out of the copy sent to AgentDock.
const hopByHop = new Set(['accept', 'accept-encoding', 'connection', 'content-length', 'content-type', 'host',
  'keep-alive', 'mcp-protocol-version', 'mcp-session-id', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade'])

// Only project known metadata into CH history. AgentDock's full response belongs to its MCP client.
export function argumentsSummary(args) {
  const result = {}
  for (const key of ['action', 'runtime', 'path', 'workdir', 'start_line', 'end_line', 'dry_run']) {
    const value = args[key]
    if (typeof value === 'number' || typeof value === 'boolean') result[key] = value
    if (typeof value === 'string' && !/[?#]|:\/\//.test(value)) result[key] = value.slice(0, 256)
  }
  if (typeof args.cmd === 'string') result.cmd = args.cmd.slice(0, 256)
  return result
}

export function summarize(response, status) {
  const result = response?.result
  const data = result?.structuredContent ?? {}
  const failed = status >= 400 || response?.error || result?.isError || data.command_ok === false ||
    data.timed_out === true || (Number.isInteger(data.exit_code) && data.exit_code !== 0)
  const details = [failed ? '调用失败' : '调用完成']
  if (status >= 400) details.push('HTTP ' + status)
  const code = data.code ?? response?.error?.code
  if (failed && (Number.isInteger(code) || (typeof code === 'string' && /^[A-Z_0-9]{1,60}$/.test(code)))) {
    details.push('错误码 ' + code)
  }
  if (data.status === 'running') details.push('命令仍在运行')
  if (data.timed_out) details.push('命令超时')
  if (Number.isInteger(data.exit_code)) details.push('退出码 ' + data.exit_code)
  if (Number.isInteger(data.total_lines)) details.push(data.total_lines + ' 行')
  if (Number.isInteger(data.size_bytes)) details.push(data.size_bytes + ' 字节')
  if (Array.isArray(data.entries)) details.push(data.entries.length + ' 项')
  if (Array.isArray(data.matches)) details.push(data.matches.length + ' 处匹配')
  if (data.truncated) details.push('结果已截断')
  if (!failed && !result) return failure('未能解析 AgentDock 返回，执行结果未知')
  const summary = details.join('，')
  return failed ? failure(summary) : { summary, outcome: { status: 'succeeded' } }
}

export function failure(summary) {
  return { summary, outcome: { status: 'failed', error: { code: 'nativeFailure', message: summary, retryable: false } } }
}

export function advertise(tool) {
  const schema = tool.inputSchema
  if (!schema || schema.properties?.ch_request_id) return
  schema.properties = { ...schema.properties, ch_request_id: {
    type: 'string', description: 'For CodexHost tasks, copy request_id from the triggering ch.message.created event. Omit for other calls.'
  } }
}

function forwardable(headers) {
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !hopByHop.has(name)))
}

function post(port, body, headers, signal) {
  const payload = JSON.stringify(body)
  return new Promise((resolve, reject) => {
    const upstream = request({ hostname: '127.0.0.1', port, path: '/mcp', method: 'POST', agent: false, signal,
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream',
        'content-length': Buffer.byteLength(payload), ...headers } }, res => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('error', reject)
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }))
    })
    upstream.on('error', reject)
    upstream.end(payload)
  })
}

// Streamable HTTP replies with plain JSON or with an event stream whose last data line is the response.
function parse({ headers, text }) {
  if (!text) return null
  if (!String(headers['content-type'] ?? '').includes('text/event-stream')) return JSON.parse(text)
  const data = text.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trim())
  return data.length ? JSON.parse(data.at(-1)) : null
}

function parseSafely(response) {
  try { return parse(response) } catch { return null }
}

// One MCP session serves all callers. Every request still carries the caller's own credentials, which AgentDock checks.
export function createAgentDockClient(port) {
  let session = null
  let opening = null

  async function open(headers, signal) {
    const init = await post(port, { jsonrpc: '2.0', id: 'ch-init', method: 'initialize',
      params: { protocolVersion, capabilities: {}, clientInfo: { name: 'ch-dot-bridge', version: '1.0.0' } } },
      forwardable(headers), signal)
    if (init.status !== 200) return { status: init.status, body: parseSafely(init), headers: init.headers }
    const sessionId = init.headers['mcp-session-id']
    const next = { 'mcp-protocol-version': protocolVersion, ...(sessionId && { 'mcp-session-id': sessionId }) }
    await post(port, { jsonrpc: '2.0', method: 'notifications/initialized' }, { ...forwardable(headers), ...next }, signal)
    session = next
    return { status: 200, body: null }
  }

  function ensure(headers, signal) {
    if (session) return null
    opening ??= open(headers, signal).finally(() => { opening = null })
    return opening
  }

  async function send(message, headers, signal) {
    const response = await post(port, message, { ...forwardable(headers), ...session }, signal)
    return { status: response.status, body: parseSafely(response), headers: response.headers }
  }

  return {
    async challenge() {
      return post(port, { jsonrpc: '2.0', id: 'ch-challenge', method: 'ping' }, {}, AbortSignal.timeout(3000))
    },
    async call(message, headers, signal) {
      const opened = await ensure(headers, signal)
      if (opened && opened.status !== 200) return opened
      const response = await send(message, headers, signal)
      if (response.status !== 404) return response
      // AgentDock dropped the session, so it is opened again once.
      session = null
      const reopened = await ensure(headers, signal)
      if (reopened && reopened.status !== 200) return reopened
      return send(message, headers, signal)
    }
  }
}
