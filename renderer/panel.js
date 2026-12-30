'use strict';
const $ = id => document.getElementById(id);
const bridge = window.pluginBridge;
const strings = {
  title: ['QQ 聊天机器人', 'QQ Chatbot'], account: ['账号与模型', 'Account & model'],
  privacy: ['AppSecret 仅用于本次连接，不写入设置。', 'AppSecret is only kept in memory for this connection.'],
  model: ['回复模型', 'Reply model'], refresh: ['刷新', 'Refresh'], access: ['消息接入', 'Access'],
  direct: ['私聊', 'Direct messages'], group: ['群聊 @ 机器人', 'Group mentions'],
  open: ['所有人', 'Everyone'], allowlist: ['仅白名单', 'Allowlist only'], disabled: ['关闭', 'Disabled'],
  users: ['用户 OpenID', 'User OpenIDs'], groups: ['群 OpenID', 'Group OpenIDs'],
  listHint: ['每行一个 OpenID，不是 QQ 号或群号。留空会拦截全部，并在事件中显示对应 OpenID。', 'One OpenID per line, not a QQ number. An empty list blocks all and shows IDs in events.'],
  advanced: ['上下文与提示词', 'Context & prompts'], rounds: ['保留对话轮数（0–10）', 'Turns to remember (0–10)'],
  directPrompt: ['私聊提示词', 'Direct message prompt'], groupPrompt: ['群聊提示词', 'Group prompt'],
  start: ['保存设置并连接', 'Save settings & connect'], stop: ['断开连接', 'Disconnect'],
  cost: ['聊天内容会发送给所选模型，可能产生费用。', 'Messages are sent to the selected model. Charges may apply.'],
  running: ['关闭面板后仍会运行。断开连接将清空上下文和事件。', 'Runs with the panel closed. Disconnecting clears history and events.'],
  activity: ['本次连接', 'Connection'], received: ['收到', 'Received'], sent: ['已回复', 'Replied'], pending: ['处理中', 'Pending'],
  events: ['最近事件', 'Recent events'], empty: ['连接后，这里会显示收发状态。', 'Message activity will appear here once connected.'],
  guide: ['快速上手', 'Quick start'], setup: ['在 QQ 开放平台获取机器人凭据并开启消息权限。连接后，在 QQ 私聊中发送以下指令，或在已启用的群里先 @ 机器人。', 'Get bot credentials and enable messaging on QQ Open Platform. Try a command in a direct message or mention the bot in an enabled group.'],
  ping: ['检查连接', 'Test connection'], reset: ['清空当前对话', 'Reset conversation'], help: ['查看全部指令', 'List commands'],
  offline: ['未连接', 'Offline'], online: ['已连接', 'Online'], connecting: ['连接中', 'Connecting'], retrying: ['等待重连', 'Retrying'], failed: ['连接失败', 'Failed'],
  blocked: ['白名单拦截', 'Not on allowlist'], replied: ['回复成功', 'Reply sent'], sendError: ['发送失败', 'Send failed'],
  modelError: ['模型调用失败', 'Model failed'], limited: ['模型请求已限流', 'Model rate limited'], busy: ['队列已满，已忽略', 'Queue full, skipped'],
  network: ['网络不可用', 'Network unavailable'], credentials: ['请核对 AppID 和 AppSecret', 'Check AppID and AppSecret'],
  api: ['QQ 接口异常', 'QQ API error'], socket: ['网关断开', 'Gateway disconnected'], timeout: ['握手超时', 'Handshake timed out'],
  domain: ['网关地址不在允许范围内', 'Gateway not allowed'], heartbeat: ['心跳异常', 'Heartbeat lost'],
  permission: ['请重新加载插件并授权后台服务及网络访问。', 'Reload the plugin and grant service and network permissions.'],
  noModel: ['请先在 PI-Desktop 配置模型，再刷新列表。', 'Set up a model in PI-Desktop, then refresh.'],
  noScope: ['请启用私聊或群聊。', 'Enable direct messages or group mentions.'],
  invalid: ['请检查凭据、OpenID 和对话轮数。', 'Check credentials, OpenIDs and context length.'],
  active: ['请先断开已有连接。', 'Disconnect the existing connection first.'],
  bridge: ['无法访问插件服务，请在 PI-Desktop 中重新加载并授权。', 'Plugin unavailable. Reload and authorize in PI-Desktop.']
};
let lang = 0, state, fields, error, busy = false, revision = 0, lastLogs;
const t = key => strings[key]?.[lang] || key;
function appearance(info) {
  document.documentElement.dataset.base = info?.base || 'light';
  lang = /^zh/i.test(info?.locale || 'zh') ? 0 : 1;
  document.documentElement.lang = lang ? 'en' : 'zh-CN';
  document.title = t('title');
  document.querySelectorAll('[data-t]').forEach(el => { el.textContent = t(el.dataset.t); });
  for (const id of ['direct', 'group']) {
    const selected = $(id).value;
    $(id).replaceChildren(...['disabled','allowlist','open'].map(mode => new Option(t(mode), mode)));
    if (selected) $(id).value = selected;
  }
  lastLogs = null;
  render();
}
function lists() {
  for (const id of ['direct', 'group']) $(id + 'List').hidden = $(id).value !== 'allowlist';
  $('listHint').hidden = $('directList').hidden && $('groupList').hidden;
}
function describe(item) {
  return [item.scope && t(item.scope), t(item.event), item.reason && t(item.reason), item.code || '',
    item.delay && `${item.delay}s`, item.peer].filter(Boolean).join(' · ');
}
function render() {
  const phase = state?.phase || 'offline';
  const active = !['offline','failed'].includes(phase);
  $('phase').textContent = t(phase);
  $('phase').dataset.phase = phase;
  $('fields').disabled = active || busy || !fields;
  $('start').hidden = !fields || !active ? false : true;
  $('start').disabled = !state?.ready || busy || !$('model').value;
  $('stop').hidden = !active;
  $('stop').disabled = busy;
  $('notice').textContent = t(active ? 'running' : 'cost');
  const warning = error || (state && (!state.ready ? 'permission' : !active && !$('model').value && 'noModel'));
  $('alert').textContent = warning ? t(warning) : phase === 'failed' ? describe(state.logs[0]) : '';
  $('alert').hidden = !$('alert').textContent;
  if (!state) return;
  for (const id of ['received','sent','pending']) $(id).textContent = state[id];
  const key = JSON.stringify(state.logs);
  if (lastLogs === key) return;
  lastLogs = key;
  $('empty').hidden = state.logs.length > 0;
  $('logs').replaceChildren(...state.logs.map(item => {
    const row = document.createElement('li');
    const time = document.createElement('time');
    time.textContent = new Date(item.at).toTimeString().slice(0, 8);
    const text = document.createElement('span');
    text.textContent = describe(item);
    row.append(time, text);
    return row;
  }));
}
async function action(name, payload) {
  if (busy) return;
  revision++;
  busy = true;
  error = '';
  render();
  try {
    const result = await bridge.invoke(name, payload);
    if (result.error) { error = result.error; return; }
    state = result;
    if (name === 'bot.init') {
      const { models, config } = result;
      const selected = $('model').value || config.model;
      $('model').replaceChildren(...models.map(m => new Option(m.label || m.key, m.key)));
      $('model').value = models.find(m => m.key === selected)?.key || models.find(m => m.isDefault)?.key || models[0]?.key || '';
      if (!fields) {
        fields = Object.keys(config);
        for (const key of fields) if (key !== 'model') $(key).value = config[key];
        lists();
      }
    } else $('secret').value = '';
  } catch { error = 'bridge'; }
  finally { busy = false; render(); }
}
$('form').onsubmit = event => {
  event.preventDefault();
  if ($('fields').disabled || $('start').disabled) return;
  const config = Object.fromEntries(fields.map(key => [key, $(key).value]));
  config.rounds = Number(config.rounds);
  action('bot.start', { config, secret: $('secret').value });
};
$('direct').onchange = $('group').onchange = lists;
$('refresh').onclick = () => action('bot.init');
$('stop').onclick = () => action('bot.stop');
appearance();
bridge?.on('appearance:changed', appearance);
bridge?.invoke('app.getAppearance').then(appearance).catch(() => {});
action('bot.init');
async function poll() {
  const ticket = revision;
  if (fields && !busy && !document.hidden) {
    try {
      const result = await bridge.invoke('bot.status');
      if (ticket === revision) {
        state = result;
        if (error === 'bridge') error = '';
        render();
      }
    } catch { if (ticket === revision) { error = 'bridge'; render(); } }
  }
  setTimeout(poll, 1500);
}
if (bridge) setTimeout(poll, 1500);
