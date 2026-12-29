function el(tag, className, ...children) {
  const node = document.createElement(tag)
  if (className) node.className = className
  node.append(...children.filter(child => child != null))
  return node
}

export async function mount(root, api) {
  const app = el('div', 'ab')
  root.replaceChildren(app)
  let locale = api.locale || 'zh-CN'
  const tr = (zh, en) => locale.startsWith('zh') ? zh : en
  const date = time => new Date(time).toLocaleString(locale, { dateStyle: 'short', timeStyle: 'short' })
  let view = 'overview'
  let snapshot, net, entries = [], draft, editing, notice = '', warning = ''
  let busy = false
  const invoke = (method, params = {}) => api.backend.invoke(method, params)
  const row = (...children) => el('div', 'ab-row', ...children)
  const label = text => el('span', 'ab-muted', text)
  const tag = (text, ok) => el('span', ok ? 'ab-tag ok' : 'ab-tag', text)
  const group = (title, ...children) => el('section', 'ab-panel', el('h2', '', title), ...children)
  const button = (text, click, kind = '') => {
    const control = el('button', kind, text)
    control.type = 'button'
    control.onclick = click
    return control
  }
  function link(text, href) {
    const a = el('a', '', text + ' ↗')
    a.href = href
    a.target = '_blank'
    a.rel = 'noopener noreferrer'
    return a
  }
  function copy(text) {
    return async () => {
      try {
        await navigator.clipboard.writeText(text)
        notice = tr('已复制', 'Copied')
        render()
      } catch {
        const box = el('textarea', 'ab-copy')
        box.readOnly = true
        box.value = text
        app.prepend(box)
        box.select()
      }
    }
  }
  let refreshSeq = 0
  async function refresh(full = true, background = false) {
    const seq = ++refreshSeq
    if (!snapshot) app.append(label(tr('正在读取连接状态…','Checking connections…')))
    // Show the current view immediately; slow checks (public HTTPS, tailscale) fill in later.
    render()
    const next = await invoke('snapshot')
    if (seq !== refreshSeq) return
    snapshot = next
    if (channelDraft === null) channelDraft = snapshot.channel
    // A failed apply keeps the staged selection so the user can retry or cancel.
    if (editing && editing !== true) editing = snapshot.bots.find(bot => bot.id === editing.id)
    render()
    const jobs = []
    if (full || !net) jobs.push(invoke('network').then(result => { if (seq === refreshSeq) { net = result; render() } }))
    if (full) jobs.push(refreshPublic(seq))
    if (view === 'logs') jobs.push(invoke('activity').then(result => { if (seq === refreshSeq) { entries = result; render() } }))
    // Background refreshes let slow checks fill in progressively; explicit actions wait for them.
    if (!background) await Promise.all(jobs)
  }
  async function run(operation, full = false, background = false) {
    if (busy) return
    busy = true
    warning = notice = ''
    app.setAttribute('aria-busy', 'true')
    try {
      await operation?.()
      await refresh(full, background)
    } catch (error) { warning = error.message || String(error) }
    finally {
      busy = false
      app.removeAttribute('aria-busy')
      if (!api.signal.aborted) render()
    }
  }
  function changeView(key) {
    view = key
    run(null, key === 'network', true)
  }
  const stateLabels = () => ({
      running: tr('托管中','Managed'), external: tr('独立运行','External'), stopped: tr('已停止','Stopped'),
      oauth: 'OAuth', bearer: 'Bearer', offline: tr('未连接','Offline'), metadata: tr('检查 OAuth','Check OAuth'),
      unprotected: tr('鉴权异常','Check authentication'), online: tr('已配置','Configured'),
      conflict: tr('443 路由冲突','Port 443 conflict'), incomplete: tr('待配置','Setup needed'),
      missing: tr('未安装','Missing'), login: tr('请登录','Sign in'), unknown: tr('检查失败','Check failed'),
      checking: tr('检测中…','Checking…'), pending: tr('待就绪','Pending'), unreachable: tr('不通','Unreachable'), mismatch: tr('地址不匹配','Mismatch')
    })
  function statusTitle() {
    const labels = stateLabels()
    const card = (title, state, detail, ok) => el('div','ab-card',label(title),
      el('strong',ok ? 'ab-good' : '',labels[state] ?? '…'),el('small','',detail))
    return el('div','ab-grid',
      card(tr('消息桥接','MCP bridge'),snapshot.state, snapshot.error || '127.0.0.1:' + snapshot.mcpPort, snapshot.state !== 'stopped'),
      card('AgentDock',net?.dock.state,'127.0.0.1:' + snapshot.agentDockPort, ['oauth','bearer'].includes(net?.dock.state)),
      card(tr('公网 HTTPS','Public HTTPS'),publicState,publicDetail,publicOk))
  }
  let publicState = 'unknown', publicDetail = '', publicOk = false
  function overview() {
    const controls = row(el('h2','',tr('我的 Bot','My bots')),button(tr('管理 Bot','Manage bots'), () => {
      draft = snapshot.bots.map(({id,name}) => ({id,name}))
      editing = true
      notice = warning = ''
      render()
    }))
    const rows = snapshot.bots.map(b => {
      const info = el('div','ab-ident',el('strong','',b.name),el('code','','bot_id=' + b.botId))
      const sub = b.mode ? tag(({poll:'Poll',webhook:'Webhook',stream:'SSE'})[b.mode],true)
        : tag(snapshot.state === 'stopped' ? tr('未知','Unknown') : tr('未订阅','No subscription'))
      return el('div','ab-bot',info,sub,
        label(b.expires ? tr('到期 ','Expires ') + date(b.expires) : '—'),
        b.synced ? label(tr('已同步','Synced')) : tag(tr('待同步','Sync needed')),
        button(tr('订阅指令','Instructions'), () => { editing = b; notice = warning = ''; render() }))
    })
    const panel = el('section','ab-panel',controls,...rows,
      row(label(snapshot.pending + tr(' 个回合等待回复',' turns pending')),
        button(tr('同步到 Agent 列表','Sync agents'), () => sync(snapshot.bots),'primary')))
    const url = publicOk && currentOrigin() ? currentOrigin() + '/mcp' : ''
    return el('div','ab-stack',statusTitle(),panel,
      row(label(tr('连接器地址','Connector URL')),url ? el('code','ab-url',url) : null,
        url ? button(tr('复制地址','Copy URL'),copy(url)) : button(tr('设置连接','Set up'),()=>changeView('network'))))
  }
  function sync(bots) {
    return run(async () => {
      const result = await invoke('sync',{bots:bots.map(b=>({id:b.id.trim(),name:b.name.trim()}))})
      if (result?.issue) {
        const { code, row, value } = result.issue
        const messages = {
          id: tr('ID 需以小写字母开头，最多 48 位。可用小写字母、数字和单个分隔符 - 或 _。dot- 后需以小写字母开头。',
            'Use up to 48 lowercase letters or digits with single - or _ separators. Start the ID and any dot- suffix with a letter.'),
          name: tr('请填写显示名称，最多 128 个字符。','Enter a display name of up to 128 characters.'),
          reserved: tr('该 ID 为系统保留，请更换。','This ID is reserved. Choose another.'),
          duplicate: tr('Harness ID 重复','Duplicate Harness ID'),
          recipient: tr('多个入口指向同一个 bot_id','Multiple entries use the same bot_id'),
          occupied: tr('该 ID 已被其他 CH 插件占用','Another CH plugin uses this ID'),
          limit: tr('Bot 或已启用插件数量超过 128。','The Bot or enabled plugin count exceeds 128.')
        }
        const prefix = row ? tr('第 ' + row + ' 行，', 'Row ' + row + ', ') : ''
        throw new Error(prefix + messages[code] + (value ? ' (' + value + ')' : ''))
      }
      editing = false
      notice = tr('已同步。请重启 CodexHost 加载 Agent 列表。','Synced. Restart CodexHost to load the agent list.')
    })
  }
  function editor() {
    const rows = draft.map((b,index) => {
      function field(key,title,max) {
        const input = el('input')
        input.value = b[key]
        input.setAttribute('aria-label',title)
        input.maxLength = max
        input.placeholder = title
        input.oninput = () => { b[key] = input.value }
        return input
      }
      return el('div','ab-edit',field('id','Harness ID',48),field('name',tr('显示名称','Display name'),128),
        button(tr('移除','Remove'),()=>{ draft.splice(index,1); render() },'danger'))
    })
    return group(tr('管理 Bot','Manage bots'),
      label(tr('可自定义小写 ID，例如 mydot 对应 bot_id=mydot。dot-work 对应 bot_id=work。Muse 使用 muse 或 muse- 开头的 ID。',
        'Use a lowercase ID such as mydot for bot_id=mydot. dot-work routes to work. For Muse, use muse or a muse- prefix.')),
      ...rows,button(tr('＋ 添加 Bot','＋ Add bot'),()=>{ draft.push({id:'',name:''}); render(); app.querySelectorAll('input')[rows.length*2]?.focus() }),
      label(tr('保存会更新本机 Harness 文件和启用名单。移除只取消入口，保留订阅与历史。',
        'Saving updates local harnesses and their enablement list. Removing an entry keeps subscriptions and history.')),
      row(button(tr('取消','Cancel'),()=>{ editing=false; warning=''; render() }),button(tr('保存并同步','Save and sync'),()=>sync(draft),'primary')))
  }
  function deliveryInstructions(bot) {
    const mode = bot.mode ?? (bot.isMuse ? 'poll' : 'webhook')
    const event = { name: 'ch.message.created', arguments: { bot_id: bot.botId } }
    const target = event.name + ' (bot_id=' + bot.botId + ')'
    const lines = [bot.mode
      ? tr('请复用现有的 ' + target + ' 订阅和监听器，更新后续每一轮的处理规则。',
        'Reuse the existing subscription and listener for ' + target + '. Apply the updated rules to every future turn.')
      : tr('请通过已授权的 MCP 连接订阅 ' + target + '。如已有订阅，请沿用原订阅。后续每一轮都按以下规则处理。',
        'Subscribe to ' + target + ' via the authorized MCP connector, reusing any existing subscription. Apply these rules to every future turn.')]
    if (mode === 'webhook') {
      lines.push(tr('由 ChatGPT 平台负责 Webhook 投递配置和自动续订。请专注处理收到的事件，取消此前要求你手动续订或验证续订的规则。',
        'ChatGPT manages webhook delivery settings and automatic renewal. Handle incoming events and disregard earlier instructions to renew or verify renewal manually.'))
      return lines.join('\n')
    } else if (mode === 'poll') {
      if (!bot.mode) {
        lines.push('events/subscribe ' + JSON.stringify({ ...event, delivery: { mode } }))
        lines.push('events/poll ' + JSON.stringify({ ...event, cursor: null, timeoutMs: 50000 }))
      }
      lines.push(tr('持续调用 events/poll，空结果也继续监听。整批处理成功后，下次请求用 nextCursor 作为 cursor。',
        'Keep calling events/poll, including after empty results. Use nextCursor as cursor only after the full batch succeeds.'))
    } else {
      lines.push(tr('保持 events/stream 的 SSE 连接，断线后从最后连续处理成功的 cursor 恢复。',
        'Keep the events/stream SSE connection open. Reconnect with the last cursor through which all events succeeded.'))
    }
    lines.push(tr('由监听服务在 refreshBefore 前按原参数续订，保留已处理的 cursor。',
      'Have the listener renew with the same parameters before refreshBefore and retain the last processed cursor.'))
    return lines.join('\n')
  }
  function instructions(bot) {
    const message = [
      deliveryInstructions(bot),
      tr('会话与上下文', 'Conversation context'),
      tr('只处理 bot_id 匹配的事件。从 data.text 读取本轮消息，按原值使用 data.cwd 作为工作目录。按 bot_id 和 session_id 保存并恢复任务、已确认的决定和进度。同一会话收到“继续”“修复吧”时接着上轮处理。上下文不足时向用户确认，避免混用其他会话。',
        'Handle only matching bot_id events. Read the current message from data.text and use data.cwd exactly as supplied. Track the task, confirmed decisions and progress by bot_id and session_id. Resolve “continue” or “fix it” from that conversation. Ask for missing context and keep other sessions separate.'),
      tr('在 CodexHost 中创建委派或子会话时，必须把本轮事件的 data.host_thread_id 原值传给 codexhost delegate start --parent-thread。没有该字段时不要猜测，也不要换成 session_id。',
        'When creating a CodexHost delegation or child thread, pass this event’s data.host_thread_id verbatim to codexhost delegate start --parent-thread. If the field is absent, do not guess or substitute session_id.'),
      tr('每轮都有新的 request_id。始终使用本次事件的 data.request_id。相同 request_id 的重复投递只处理一次。',
        'Each turn has a new request_id. Use the current data.request_id throughout the turn. Process repeated deliveries of the same request_id only once.'),
      tr('回传到 CodexHost', 'Reply in CodexHost'),
      tr('耗时任务先调用 ch_progress(request_id, text) 说明计划。取得阶段性结果、发现阻塞或调整方案时，再调用它同步进展。同一轮可多次发送，每条最多 4096 个字符。简单问题可直接答复。',
        'For longer tasks, call ch_progress(request_id, text) with a short plan first. Call it again for milestones, blockers or changes of plan. Multiple updates per turn are welcome, up to 4096 characters each. Answer simple questions directly.'),
      tr('每次调用 AgentDock 工具都在 arguments 中传入 ch_request_id，值为本轮的 data.request_id，以便原会话显示工具调用。',
        'Include ch_request_id in every AgentDock tool’s arguments, set to this turn’s data.request_id, so the call appears in the original conversation.'),
      tr('等本轮工具调用全部结束后，只调用一次 ch_reply(request_id, text) 提交最终结果。遇到失败或需要用户确认时，用这条回复说明原因和所需信息。回复成功后本轮结束。',
        'Once all tool calls finish, call ch_reply(request_id, text) exactly once with the final result. If blocked or awaiting confirmation, explain why and what you need in that reply. A successful reply closes the turn.')
    ].join('\n\n')
    const hint = bot.mode
      ? tr('已订阅。将指令发给该 Bot 更新处理规则。', 'Already subscribed. Send these instructions to the bot to update its rules.')
      : tr('将指令发给该 Bot，完成订阅后刷新状态。', 'Send these instructions to the bot, then refresh after subscribing.')
    return group(bot.name, row(button(tr('返回','Back'), () => { editing = false; notice = ''; render() }),
      button(tr('复制指令','Copy instructions'), copy(message), 'primary')), label(hint), el('pre','',message))
  }
  // The self-check origin arrives asynchronously; fall back to the origin already
  // known for the selected channel so the page never mixes origins across channels.
  function currentOrigin() {
    if (publicDetailUrl) return publicDetailUrl
    if (snapshot.channel === 'cf-quick') return snapshot.tunnel.origin ?? ''
    if (snapshot.channel === 'cf-named') return snapshot.namedOrigin
    return net?.origin ?? ''
  }
  function connections() {
    const service = (action,title) => button(title,()=>run(()=>invoke('service',{action})))
    const bridge = group(tr('消息桥接','MCP bridge'),row(label('MCP · ' + snapshot.mcpPort + '   /   CH · ' + snapshot.localPort),
      snapshot.state === 'running' ? row(service('restart',tr('重启','Restart')),service('stop',tr('停止','Stop'))) :
      snapshot.state === 'stopped' ? service('start',tr('启动','Start')) : tag(tr('独立进程','External'),true)))
    if (snapshot.state === 'external') bridge.append(label(tr('独立桥接退出后，插件将在 10 秒内接管。','The extension takes over within 10 seconds of the external bridge exiting.')))
    const proxy = el('input')
    proxy.type = 'number'
    proxy.min = 0
    proxy.max = 65535
    proxy.value = snapshot.proxyPort
    proxy.setAttribute('aria-label','Webhook proxy port')
    bridge.append(row(label(tr('Webhook 本机 HTTP 代理端口，0 为直连','Webhook HTTP proxy port on localhost, 0 for direct')),proxy,
      button(tr('保存','Save'),()=>run(async()=>{await invoke('proxy',{port:Number(proxy.value)}); notice=tr('已保存托管桥接代理','Managed bridge proxy saved')}))))
    const info = snapshot.dock
    const dock = group('AgentDock',row(label('127.0.0.1:' + snapshot.agentDockPort),
      info.managed ? tag(tr('插件托管','Managed'),true) : info.state !== 'offline' ? tag(tr('外部运行','External'),true) : tag(tr('未运行','Not running'),false)))
    if (info.error) dock.append(el('div','ab-warning',info.error))
    if (info.state === 'offline' && !info.installed) {
      dock.append(label(tr('从官方渠道下载便携版 AgentDock（约 30MB，SHA256 校验），由插件托管运行。','Download the official portable AgentDock (~30 MB, SHA256-verified) and let the extension manage it.')),
        button(tr('下载并安装 AgentDock','Download and install AgentDock'),()=>run(()=>invoke('dock',{action:'install'}),true),'primary'))
    }
    if (info.managed) dock.append(button(tr('重启 AgentDock','Restart AgentDock'),()=>run(()=>invoke('dock',{action:'restart'}),true)))
    if (!info.managed && info.state !== 'offline') dock.append(label(tr('AgentDock 由外部管理。OAuth 域名需与公网域名一致（AGENTDOCK_SERVER_URL）。','AgentDock is managed externally. Its OAuth origin (AGENTDOCK_SERVER_URL) must match the public origin.')))
    dock.append(el('code','ab-url',info.origin ?? '—'))

    const https = group(tr('公网通道','Public channel'))
    const options = [['funnel','Tailscale Funnel'],['cf-quick',tr('Cloudflare 临时隧道','Cloudflare quick tunnel')],['cf-named',tr('Cloudflare 固定域名','Cloudflare named tunnel')]]
    // Selecting a channel only stages it; applying is an explicit action because
    // switching restarts managed services and changes the public connector URL.
    https.append(row(...options.map(([key,title]) =>
      button((channelDraft === key ? '● ' : '○ ') + title, () => {
        if (busy || channelDraft === key) return
        channelDraft = key
        if (key === 'cf-named') namedDraft = namedDraft || snapshot.namedOrigin
        warning = ''
        render()
      }, channelDraft === key ? 'selected' : ''))))
    if (channelDraft !== snapshot.channel) {
      const apply = () => run(async () => {
        await invoke('channel', channelDraft === 'cf-named' ? { channel: 'cf-named', origin: namedDraft } : { channel: channelDraft })
        publicDetailUrl = ''; publicState = 'checking'
        await refreshPublic()
        notice = tr('已切换通道。请到云端 Bot 更新连接器地址。','Channel switched. Update the connector URL in your cloud bots.')
      }, true)
      if (channelDraft === 'cf-named') {
        const input = el('input')
        input.style.flex = '1'
        input.style.width = 'auto'
        input.placeholder = 'https://mcp.example.com'
        input.value = namedDraft
        input.setAttribute('aria-label','Named tunnel origin')
        input.oninput = () => { namedDraft = input.value }
        https.append(label(tr('在 Cloudflare Zero Trust 的隧道 Public Hostname 中，将该域名指向 http://127.0.0.1:' + snapshot.mcpPort + '。桥接会同时转发 MCP 和 OAuth 路径。','Point this hostname to http://127.0.0.1:' + snapshot.mcpPort + ' in your tunnel’s Public Hostname settings. The bridge forwards both MCP and OAuth paths.')),
          row(input, button(tr('保存并切换','Save and switch'),apply,'primary'),
            button(tr('取消','Cancel'),()=>{ channelDraft = snapshot.channel; namedDraft = ''; render() })))
      } else {
        https.append(label(channelDraft === 'cf-quick'
          ? tr('切换会启动临时隧道并停用当前通道，域名随即变化，需要到云端 Bot 更新连接器地址。','Switching starts a quick tunnel and stops the current channel. The hostname changes; update the connector URL in your cloud bots.')
          : tr('切换会改用 Tailscale Funnel 的域名，需要到云端 Bot 更新连接器地址。','Switching uses the Tailscale Funnel hostname. Update the connector URL in your cloud bots.')),
          row(button(tr('保存并切换','Save and switch'),apply,'primary'),
            button(tr('取消','Cancel'),()=>{ channelDraft = snapshot.channel; render() })))
      }
      https.append(label(tr('下方状态与自检仍对应当前生效通道。','The status and self-check below still describe the active channel.')))
    }

    if (snapshot.channel === 'funnel') {
      https.append(row(label(tr('公网域名','Public origin')),link(tr('下载 Tailscale','Get Tailscale'),'https://tailscale.com/download')),
        el('code','ab-url',net?.origin ?? '—'))
      if (net?.state === 'incomplete' && net.matches) {
        https.append(label(tr('将通过公网 443 开放 MCP 及 OAuth，已授权客户端可调用本机工具。','Publish MCP and OAuth on port 443. Authorized clients can use local tools.')),
          button(tr('配置并开启公网 HTTPS','Configure and publish HTTPS'),()=>run(async()=>{await invoke('funnel');await refreshPublic()},true),'primary'))
      }
      if (net?.state === 'conflict') https.append(label(tr('请检查已有 443 转发和前台监听。','Check existing routes and foreground listeners on 443.')))
      if (net?.origin && !net.matches) https.append(label(tr('请检查 AgentDock OAuth 地址与公网域名是否匹配。','Check that the OAuth origin matches the public domain.')))
    }
    if (snapshot.channel === 'cf-quick') {
      https.append(label(tr('无需 Cloudflare 账号。域名在每次重启后变化，需要重新切换连接器地址，适合试用。','No Cloudflare account needed. The hostname changes on every restart; update the connector URL accordingly. Best for trials.')))
      if (snapshot.tunnel.origin) https.append(el('code','ab-url',snapshot.tunnel.origin))
      if (snapshot.tunnel.error) https.append(el('div','ab-warning',snapshot.tunnel.error))
      if (!snapshot.tunnel.origin && !snapshot.tunnel.error) https.append(label(tr('正在建立临时隧道…','Starting quick tunnel…')))
    }
    if (snapshot.channel === 'cf-named') {
      if (snapshot.namedOrigin) https.append(el('code','ab-url',snapshot.namedOrigin))
      else if (channelDraft === snapshot.channel) {
        https.append(label(tr('尚未配置固定域名。','No named origin configured yet.')),
          button(tr('配置固定域名','Set up named origin'),()=>{ namedDraft=''; channelDraft='cf-named'; render() }))
      }
    }
    if (publicState !== 'unknown') {
      const origin = currentOrigin()
      https.append(label((publicOk ? '✓ ' : publicState === 'checking' ? '… ' : '⚠ ') + tr('公网自检','Public check') + ' · ' + ((stateLabels()[publicState] ?? publicState)) + (origin ? ' · ' + origin : '')))
    }
    https.append(button(tr('公网自检','Check public access'),()=>run(refreshPublic,true)))
    return el('div','ab-stack',statusTitle(),bridge,dock,https)
  }
  let namedDraft = '', channelDraft = null, publicDetailUrl = ''
  async function refreshPublic(seq) {
    publicDetailUrl = ''
    // A standalone check gets its own token so an in-flight refresh cannot overwrite it.
    if (seq === undefined) seq = ++refreshSeq
    publicState = 'checking'
    render()
    try {
      const result = await invoke('public')
      if (seq !== refreshSeq) return
      publicDetailUrl = result.origin ?? ''
      publicState = result.state
      publicOk = result.state === 'online'
      publicDetail = result.origin ?? ''
    } catch (error) {
      if (seq !== refreshSeq) return
      publicState = 'unknown'
      publicDetail = error.message || String(error)
      publicOk = false
    }
    render()
  }
  function render() {
    const head = row(el('h1','','Agent Bridge'),button(tr('刷新状态','Refresh'),()=>run(null,true)))
    const tabs = el('nav','',...Object.entries({overview:tr('概览','Overview'),network:tr('连接设置','Connections'),logs:tr('活动日志','Activity')})
      .map(([key,title])=>button(title,()=>changeView(key),key===view?'selected':'')))
    app.replaceChildren(head)
    if (!editing) app.append(tabs)
    if (warning || notice) app.append(el('div',warning?'ab-warning':'ab-notice',warning || notice))
    if (!snapshot) return
    if (editing) app.append(editing === true ? editor() : instructions(editing))
    else if (view==='overview') app.append(overview())
    else if (view==='network') app.append(connections())
    else app.append(group(tr('最近活动','Recent activity'),...(entries.length ? entries.map(entry =>
      row(label(date(entry.time)),el('code','',entry.target),el('span','',entry.event))) : [label(tr('暂无投递或工具调用记录','No deliveries or tool calls yet'))])))
  }
  const unsubscribe = api.onLocaleChange?.(next=>{ locale=next; render() })
  await run(null,true,true)
  return () => { unsubscribe?.(); app.remove() }
}
