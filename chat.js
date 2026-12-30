'use strict';

const OPEN_ID = /^[a-zA-Z0-9_-]{1,128}$/;
const HELP = '/new 清空本会话\n/bot-ping 测试连接\n/bot-status 查看上下文\n/bot-help 查看帮助';

function defaults() {
  return { appId: '', model: '', direct: 'open', group: 'disabled', directAllow: '', groupAllow: '',
    directPrompt: '', groupPrompt: '', rounds: 6 };
}

// Explicit projection: never pass the credential field through to plugin settings.
function configFrom(input) {
  const config = defaults();
  if (!input || typeof input !== 'object') return null;
  for (const field of Object.keys(config)) {
    if (typeof input[field] !== typeof config[field]) return null;
    config[field] = typeof input[field] === 'string' ? input[field].trim() : input[field];
  }
  if (!/^\d{1,24}$/.test(config.appId) || !config.model.includes('/') || config.model.length > 512 ||
      !Number.isInteger(config.rounds) || config.rounds < 0 || config.rounds > 10) return null;
  for (const scope of ['direct', 'group']) {
    if (!['disabled', 'open', 'allowlist'].includes(config[scope]) || config[scope + 'Prompt'].length > 2000) return null;
    const ids = config[scope + 'Allow'].split(/[\s,，]+/).filter(Boolean);
    if (ids.length > 200 || ids.some(id => !OPEN_ID.test(id))) return null;
    config[scope + 'Allow'] = [...new Set(ids)].join('\n');
  }
  return config;
}

function splitReply(text) {
  const chars = Array.from(text.trim());
  const parts = [];
  for (let start = 0; start < chars.length && parts.length < 4; start += 1200) {
    const more = start === 3600 && chars.length > 4800;
    const part = chars.slice(start, start + 1200).join('').trim();
    if (part) parts.push(part + (more ? '…（回复已截断）' : ''));
  }
  return parts;
}

class Chat {
  constructor(config, gateway, complete, log) {
    this.config = config;
    this.gateway = gateway;
    this.complete = complete;
    this.log = log;
    this.seen = new Set();
    this.history = new Map();
    this.queues = new Map();
    this.pending = 0;
    this.received = 0;
    this.sent = 0;
  }

  accept(type, d) {
    const group = type === 'GROUP_AT_MESSAGE_CREATE';
    if ((!group && type !== 'C2C_MESSAGE_CREATE') || !d?.author || d.author.bot || this.gateway.closed) return;
    const scope = group ? 'group' : 'direct';
    const sender = group ? d.author.member_openid : d.author.user_openid;
    const peer = group ? d.group_openid : sender;
    if (![sender, peer].every(id => typeof id === 'string' && OPEN_ID.test(id)) ||
        typeof d.id !== 'string' || !d.id || d.id.length > 512) return;
    const key = `${scope}:${peer}:${sender}`;
    const unique = `${key}:${d.id}`;
    if (this.seen.has(unique)) return;
    this.seen.add(unique);
    if (this.seen.size > 2000) this.seen.delete(this.seen.values().next().value);
    this.received++;
    const mode = this.config[scope];
    if (mode === 'disabled') return this.log('disabled', { scope });
    if (mode === 'allowlist' && !this.config[scope + 'Allow'].split('\n').includes(peer)) {
      return this.log('blocked', { scope, peer });
    }
    let text = typeof d.content === 'string' ? d.content.trim() : '';
    if (group) text = text.replace(/^<@!?[\w-]+>\s*/, '').trim();
    const queue = this.queues.get(key) || { size: 0, tail: Promise.resolve() };
    if (queue.size >= 4 || this.pending >= 20) return this.log('busy', { scope });
    const msg = { group, peer, key, scope, id: d.id, text, time: Date.now() };
    this.queues.set(key, queue);
    queue.size++;
    this.pending++;
    queue.tail = queue.tail.then(() => this.answer(msg)).catch(err => {
      if (!this.gateway.closed) this.log('sendError', { scope, code: err?.number || 0 });
    }).finally(() => {
      this.pending--;
      if (!--queue.size) this.queues.delete(key);
    });
  }

  async answer(msg) {
    if (this.gateway.closed) return;
    const { text, key, scope } = msg;
    const previous = this.history.get(key) || [];
    let reply;
    let remember = false;
    if (Date.now() - msg.time > 120000) reply = '等待时间过长，请重新发送。';
    else if (!text) reply = '请发送文字消息，我暂时无法读取附件。';
    else if (text.length > 6000) reply = '消息太长了，请分开发送。';
    else if (['/new', '/reset', '/clear'].includes(text)) {
      this.history.delete(key);
      reply = '已清空本会话，开始新的对话。';
    } else if (['/bot-help', '/help'].includes(text)) reply = HELP;
    else if (['/bot-ping', '/ping'].includes(text)) reply = 'Pong！机器人在线。';
    else if (['/bot-status', '/status'].includes(text)) reply = `在线 · 已保留 ${previous.length / 2} 轮对话`;
    else {
      try {
        const result = await this.complete({
          modelKey: this.config.model,
          system: `你是 QQ ${msg.group ? '群聊' : '私聊'}中的 AI 助手。请使用简洁的纯文本回复。你不能读取本机资料或执行操作。\n${this.config[scope + 'Prompt']}`,
          messages: [...previous, { role: 'user', content: text }]
        });
        reply = result.text.trim();
        if (!reply) throw new Error('empty');
        remember = this.config.rounds > 0;
      } catch (err) {
        if (this.gateway.closed) return;
        const limited = err?.code === 'RATE_LIMITED';
        this.log(limited ? 'limited' : 'modelError', { scope });
        reply = limited ? '请求太频繁，请稍后再试。' : '暂时无法生成回复，请稍后再试。';
      }
    }
    const parts = splitReply(reply);
    for (const [i, part] of parts.entries()) {
      if (this.gateway.closed) return;
      await this.gateway.reply(msg, part, i + 1);
    }
    if (this.gateway.closed) return;
    if (remember) {
      const next = [...previous, { role: 'user', content: text }, { role: 'assistant', content: parts.join('') }];
      this.history.delete(key);
      this.history.set(key, next.slice(-2 * this.config.rounds));
      if (this.history.size > 100) this.history.delete(this.history.keys().next().value);
    }
    this.sent++;
    this.log('replied', { scope });
  }
}

module.exports = { Chat, configFrom, defaults, splitReply };
