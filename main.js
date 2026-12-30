'use strict';

const { Gateway } = require('./gateway');
const { Chat, defaults, configFrom } = require('./chat');
const SERVICE = 'pi-qqbot-gateway';
const COMMAND = 'pi-qqbot.open';
let ready = false;
let config = defaults();
let phase = 'offline';
let gateway, chat;
let revision = 0;
const logs = [];

function log(event, fields = {}) {
  logs.unshift({ event, at: Date.now(), ...fields });
  if (logs.length > 40) logs.pop();
}

function status() {
  return { phase, ready, logs: logs.slice(), received: chat?.received || 0,
    sent: chat?.sent || 0, pending: chat?.pending || 0 };
}

function stop() {
  revision++;
  gateway?.stop();
  gateway = chat = null;
  logs.length = 0;
  phase = 'offline';
}

async function onLoad() {
  config = configFrom((await pi.plugin.getSettings()).qq) || defaults();
  pi.services.register({ id: SERVICE, start() { ready = true; }, stop() { ready = false; stop(); } });
  await pi.commands.register({ id: COMMAND, title: 'QQ 聊天机器人：打开控制台',
    keywords: ['QQ', 'qqbot', 'pi-qqbot'], run: () => pi.ui.openPanel({ title: 'QQ 聊天机器人' }) });
}

async function onUnload() {
  ready = false;
  stop();
  await pi.services.unregister(SERVICE);
  await pi.commands.unregister(COMMAND);
}

async function onPanelInvoke(channel, payload) {
  if (channel === 'bot.status') return status();
  if (channel === 'bot.init') {
    const models = await pi.models.list().catch(() => []);
    return { ...status(), config, models };
  }
  if (channel === 'bot.stop') { stop(); return status(); }
  if (channel !== 'bot.start') throw new Error('Unsupported action');
  if (!ready) return { error: 'permission' };
  if (gateway && !gateway.closed) return { error: 'active' };
  const next = configFrom(payload?.config);
  const secret = typeof payload?.secret === 'string' ? payload.secret.trim() : '';
  if (!next || !secret || secret.length > 512 || /\s/.test(secret)) return { error: 'invalid' };
  if (next.group === 'disabled' && next.direct === 'disabled') return { error: 'noScope' };
  const attempt = ++revision;
  const models = await pi.models.list();
  if (!models.some(m => m.key === next.model)) return { error: 'noModel' };
  if (revision !== attempt) return status();
  await pi.plugin.setSettings({ qq: next });
  if (revision !== attempt) return status();
  stop();
  config = next;
  const transport = {
    events: pi.events,
    net: {
      fetch: input => pi.net.fetch(input),
      websocket: {
        connect: input => pi.net.websocket.connect(input),
        send: input => pi.net.websocket.send(input),
        close: input => pi.net.websocket.close(input)
      }
    }
  };
  const connection = new Gateway(transport, next.appId, secret, (state, error, delay) => {
    if (gateway !== connection) return;
    phase = state;
    log(state, { reason: error?.label, code: error?.number, delay });
  }, (type, data) => {
    if (gateway === connection) chat.accept(type, data);
  });
  gateway = connection;
  chat = new Chat(next, connection, input => pi.agent.complete(input), log);
  connection.start();
  return status();
}

module.exports = { onLoad, onUnload, onPanelInvoke };
