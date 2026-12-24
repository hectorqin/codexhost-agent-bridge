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
  async function refresh(full = true) {
    snapshot = await invoke('snapshot')
    if (full || !net) net = await invoke('network')
    if (view === 'logs') entries = await invoke('activity')
  }
  async function run(operation, full = false) {
    if (busy) return
    busy = true
    warning = notice = ''
    app.setAttribute('aria-busy', 'true')
    try {
      await operation?.()
      await refresh(full)
    } catch (error) { warning = error.message || String(error) }
    finally {
      busy = false
      app.removeAttribute('aria-busy')
      if (!api.signal.aborted) render()
    }
  }
  function changeView(key) {
    view = key
    run(null, key === 'network')
  }
  function statusTitle() {
    const labels = {
      running: tr('托管中','Managed'), external: tr('独立运行','External'), stopped: tr('已停止','Stopped'),
      oauth: 'OAuth', bearer: 'Bearer', offline: tr('未连接','Offline'), metadata: tr('检查 OAuth','Check OAuth'),
      unprotected: tr('鉴权异常','Check authentication'), online: tr('已配置','Configured'),
      conflict: tr('443 路由冲突','Port 443 conflict'), incomplete: tr('待配置','Setup needed'),
      missing: tr('未安装','Missing'), login: tr('请登录','Sign in'), unknown: tr('检查失败','Check failed')
    }
    const card = (title, state, detail, ok) => el('div','ab-card',label(title),
      el('strong',ok ? 'ab-good' : '',labels[state] ?? '…'),el('small','',detail))
    return el('div','ab-grid',
      card(tr('消息桥接','MCP bridge'),snapshot.state, snapshot.error || '127.0.0.1:' + snapshot.mcpPort, snapshot.state !== 'stopped'),
      card('AgentDock',net?.dock.state,'127.0.0.1:' + snapshot.agentDockPort, ['oauth','bearer'].includes(net?.dock.state)),
      card(tr('公网 HTTPS','Public HTTPS'),net?.state,'Tailscale Funnel · 443',net?.state === 'online'))
  }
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
        button(tr('订阅指令','Instructions'), () => { editing = b; render() }))
    })
    const panel = el('section','ab-panel',controls,...rows,
      row(label(snapshot.pending + tr(' 个回合等待回复',' turns pending')),
        button(tr('同步到 Agent 列表','Sync agents'), () => sync(snapshot.bots),'primary')))
    const url = net?.origin && net.state === 'online' ? net.origin + '/mcp' : ''
    return el('div','ab-stack',statusTitle(),panel,
      row(label(tr('连接器地址','Connector URL')),url ? el('code','ab-url',url) : null,
        url ? button(tr('复制地址','Copy URL'),copy(url)) : button(tr('设置连接','Set up'),()=>changeView('network'))))
  }
  function sync(bots) {
    return run(async () => {
      await invoke('sync',{bots:bots.map(b=>({id:b.id.trim(),name:b.name.trim()}))})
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
      label(tr('使用 dot、muse 或带后缀的 ID。dot-work 对应 bot_id=work，muse-work 对应 bot_id=muse-work。',
        'Use dot, muse or a suffixed ID. dot-work routes to work, muse-work routes to muse-work.')),
      ...rows,button(tr('＋ 添加 Bot','＋ Add bot'),()=>{ draft.push({id:'',name:''}); render(); app.querySelectorAll('input')[rows.length*2]?.focus() }),
      label(tr('保存会更新本机 Harness 文件和启用名单。移除只取消入口，保留订阅与历史。',
        'Saving updates local harnesses and their enablement list. Removing an entry keeps subscriptions and history.')),
      row(button(tr('取消','Cancel'),()=>{ editing=false; warning=''; render() }),button(tr('保存并同步','Save and sync'),()=>sync(draft),'primary')))
  }
  function instructions(bot) {
    const mode = bot.mode ?? (bot.id.startsWith('muse') ? 'poll' : 'webhook')
    const params = { name:'ch.message.created', arguments:{bot_id:bot.botId}, delivery:{mode} }
    const message = tr('请通过已授权的 MCP 连接订阅 ch.message.created，bot_id=', 'Subscribe via the authorized MCP connector to ch.message.created, bot_id=') + bot.botId +
      (mode === 'webhook' ? tr('，使用 webhook 并由平台提供回调和签名密钥。',' using the platform webhook URL and signing secret.') :
        '\nevents/subscribe ' + JSON.stringify(params) + '\nevents/' + mode + ' ' + JSON.stringify({name:params.name,arguments:params.arguments,cursor:null,...(mode==='poll'?{timeoutMs:50000}:{})}) +
        tr('\n保持监听，处理成功后推进 cursor。','\nKeep listening, advancing cursor only after processing.')) +
      tr('\n按 session_id 区分会话。调用 AgentDock 时附带 ch_request_id=request_id，通过 ch_progress(request_id, text) 更新进度，最后调用一次 ch_reply(request_id, text)。',
        '\nSeparate sessions by session_id. Include ch_request_id=request_id in AgentDock calls, send progress with ch_progress(request_id, text) and finish once with ch_reply(request_id, text).')
    return group(bot.name,el('pre','',message),row(button(tr('返回','Back'),()=>{editing=false; notice=''; render()}),button(tr('复制指令','Copy instructions'),copy(message),'primary')))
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
    const dock = group('AgentDock',row(label('127.0.0.1:' + snapshot.agentDockPort),link(tr('下载 AgentDock','Get AgentDock'),'https://www.nexusdock.co/download/')),
      label(tr('在 AgentDock 启用 OAuth，将 AGENTDOCK_SERVER_URL 设为 Funnel 域名（含 https://）。','Enable OAuth in AgentDock and set AGENTDOCK_SERVER_URL to the HTTPS Funnel origin.')),
      el('code','ab-url',net?.dock.origin ?? '—'))
    const https = group('Tailscale Funnel',row(label(tr('公网域名','Public origin')),link(tr('下载 Tailscale','Get Tailscale'),'https://tailscale.com/download')),
      el('code','ab-url',net?.origin ?? '—'))
    if (net?.origin && !net.matches) https.append(label(tr('请检查 AgentDock OAuth 地址与公网域名是否匹配。','Check that the OAuth origin matches the public domain.')))
    if (net?.state === 'incomplete' && net.matches) {
      https.append(label(tr('将通过公网 443 开放 MCP 及 OAuth，已授权客户端可调用本机工具。','Publish MCP and OAuth on port 443. Authorized clients can use local tools.')),
        button(tr('配置并开启公网 HTTPS','Configure and publish HTTPS'),()=>run(()=>invoke('funnel'),true),'primary'))
    }
    if (net?.state === 'conflict') https.append(label(tr('请检查已有 443 转发和前台监听。','Check existing routes and foreground listeners on 443.')))
    return el('div','ab-stack',statusTitle(),bridge,dock,https)
  }
  function render() {
    const head = row(el('h1','','Agent Bridge'),button(tr('刷新状态','Refresh'),()=>run(null,true)))
    const tabs = el('nav','',...Object.entries({overview:tr('概览','Overview'),network:tr('连接设置','Connections'),logs:tr('活动日志','Activity')})
      .map(([key,title])=>button(title,()=>changeView(key),key===view?'selected':'')))
    app.replaceChildren(head)
    if (!editing) app.append(tabs)
    if (warning || notice) app.append(el('div',warning?'ab-warning':'ab-notice',warning || notice))
    if (!snapshot) return
    if (editing) app.append(editing===true?editor():instructions(editing))
    else if (view==='overview') app.append(overview())
    else if (view==='network') app.append(connections())
    else app.append(group(tr('最近活动','Recent activity'),...(entries.length ? entries.map(entry =>
      row(label(date(entry.time)),el('code','',entry.target),el('span','',entry.event))) : [label(tr('暂无投递或工具调用记录','No deliveries or tool calls yet'))])))
  }
  const unsubscribe = api.onLocaleChange?.(next=>{ locale=next; render() })
  app.append(label(tr('正在读取连接状态…','Checking connections…')))
  await run(null,true)
  return () => { unsubscribe?.(); app.remove() }
}
