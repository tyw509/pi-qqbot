'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { Chat, defaults, configFrom, splitReply } = require('../chat');
const { Gateway } = require('../gateway');
const plugin = require('../main');
const manifest = require('../manifest.json');
const config = { ...defaults(), appId: '123', model: 'example/model', group: 'open' };
const tick = () => new Promise(resolve => setImmediate(resolve));
const direct = 'C2C_MESSAGE_CREATE';
const group = 'GROUP_AT_MESSAGE_CREATE';
function event(id, content, user = 'alice', room = 'room') {
  return { id, content, author: { user_openid: user, member_openid: user }, group_openid: room };
}
function fixture(options, complete) {
  const calls = [], replies = [], logs = [];
  const gateway = { closed: false, reply: async (msg, text, seq) => replies.push({ msg, text, seq }) };
  const chat = new Chat({ ...config, ...options }, gateway, async input => {
    calls.push(input);
    return complete ? complete(input) : { text: 'ok' };
  }, (name, data) => logs.push({ name, ...data }));
  return { chat, gateway, calls, replies, logs };
}

test('settings allowlist, validation and secret exclusion', () => {
  const clean = configFrom({ ...config, secret: 'ignored', groupAllow: 'g1,g2，g1' });
  assert.equal(clean.groupAllow, 'g1\ng2');
  assert(!('secret' in clean));
  for (const bad of [{ group: 'unknown' }, { rounds: -1 }, { groupAllow: '../etc' }, { appId: 'a' }]) {
    assert.equal(configFrom({ ...config, ...bad }), null);
  }
});

test('private and group access, duplicate, bot and non-mention filtering', async () => {
  const { chat, calls, logs, replies } = fixture({ group: 'allowlist', groupAllow: 'room', direct: 'allowlist' });
  chat.accept(direct, event('a', '/help'));
  chat.accept(group, event('b', 'hello', 'alice', 'other'));
  chat.accept('GROUP_MESSAGE_CREATE', event('c', 'hello'));
  chat.accept(group, { ...event('d', 'hi'), author: { member_openid: 'x', bot: true } });
  for (let i = 0; i < 2; ++i) chat.accept(group, event('e', '<@!123> hello'));
  await tick();
  assert.deepEqual(logs.map(x => x.name), ['blocked', 'blocked', 'replied']);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].messages[0].content, 'hello');
  assert.equal(replies[0].msg.peer, 'room');
});

test('per-user, per-group queues, context, reset and commands', async () => {
  const { chat, calls, replies } = fixture({ rounds: 1 });
  chat.accept(group, event('1', 'first'));
  chat.accept(group, event('2', 'second'));
  chat.accept(group, event('3', 'another user', 'bob'));
  chat.accept(group, event('4', 'another group', 'alice', 'elsewhere'));
  chat.accept(direct, event('5', 'private'));
  await tick();
  assert.deepEqual(calls.map(c => c.messages.length), [1,1,1,1,3]);
  assert.deepEqual(calls[4].messages.map(m => m.content), ['first', 'ok', 'second']);
  chat.accept(group, event('6', '/new'));
  chat.accept(group, event('7', '/bot-ping'));
  chat.accept(group, event('8', 'after reset'));
  await tick();
  assert.equal(calls.length, 6);
  assert.equal(calls.at(-1).messages.length, 1);
  assert.match(replies.at(-2).text, /Pong/);
  assert.equal(chat.pending, 0);
});

test('model error does not leak provider text or poison history', async () => {
  const { chat, replies, logs } = fixture({}, () => { throw new Error('sensitive detail'); });
  chat.accept(direct, event('m', 'question'));
  await tick();
  assert.equal(logs[0].name, 'modelError');
  assert(!JSON.stringify([logs, replies]).includes('sensitive detail'));
  assert.equal(chat.history.size, 0);
});

test('long replies preserve Unicode and use increasing sequence numbers', async () => {
  const text = '🐧'.repeat(5000);
  assert.equal(splitReply(text).length, 4);
  const { chat, replies } = fixture({}, () => ({ text }));
  chat.accept(direct, event('m', 'question'));
  await tick();
  assert.deepEqual(replies.map(r => r.seq), [1,2,3,4]);
  assert.equal(replies[0].text, '🐧'.repeat(1200));
  assert.match(replies[3].text, /截断/);
});

test('queue cap and stop suppress late model replies', async () => {
  let finish;
  const { chat, gateway, calls, replies, logs } = fixture({}, () => new Promise(resolve => { finish = resolve; }));
  for (let i = 0; i < 5; i++) chat.accept(direct, event(String(i), 'ask'));
  await tick();
  assert.equal(logs[0].name, 'busy');
  gateway.closed = true;
  finish({ text: 'late' });
  await tick();
  assert.equal(calls.length, 1);
  assert.equal(replies.length, 0);
  assert.equal(chat.pending, 0);
});

const response = (data, status = 200) => ({ bodyText: JSON.stringify(data), status });
function host() {
  const events = new EventEmitter();
  const frames = [], requests = [];
  let counter = 0;
  const emit = data => events.emit('net:websocket:message', { type: 'message', socketId: `ws-${counter}`, data: JSON.stringify(data) });
  const net = {
    async fetch(input) {
      requests.push(input);
      if (input.url.endsWith('getAppAccessToken')) return response({ access_token: 'fake-token', expires_in: 7200 });
      if (input.url.endsWith('/gateway')) return response({ url: 'wss://api.sgroup.qq.com/websocket' });
      return response({ id: 'sent' });
    },
    websocket: {
      async connect() {
        counter++;
        emit({ op: 10, d: { heartbeat_interval: 30000 } });
        return { socketId: `ws-${counter}` };
      },
      async send(input) { frames.push(JSON.parse(input.data)); },
      async close() {}
    }
  };
  return { net, events, emit, frames, requests };
}

test('gateway auth, early HELLO, heartbeat, disconnect and resume', async t => {
  const h = host();
  const phases = [];
  const gw = new Gateway(h, config.appId, 'fixture', phase => phases.push(phase), () => {});
  t.after(() => gw.stop());
  gw.start();
  await tick();
  assert.equal(h.frames[0].d.intents, 1 << 25);
  h.emit({ op: 0, t: 'READY', d: { session_id: 'session' }, s: 35 });
  h.emit({ op: 1 });
  assert.deepEqual(h.frames[1], { op: 1, d: 35 });
  h.emit({ op: 7 });
  assert.equal(phases.at(-1), 'retrying');
  clearTimeout(gw.timer);
  gw.timer = null;
  await gw.connect();
  assert.equal(h.frames[2].op, 6);
  assert.equal(h.frames[2].d.seq, 35);
  h.emit({ op: 0, t: 'RESUMED', s: 36 });
  assert.equal(phases.at(-1), 'online');
});

test('401 refreshes once; untrusted gateway is rejected', async t => {
  const h = host();
  let posts = 0;
  const fetch = h.net.fetch;
  h.net.fetch = async input => {
    if (input.url.endsWith('/messages') && ++posts === 1) return response({}, 401);
    if (input.url.endsWith('/gateway')) return response({ url: 'wss://bot.qq.com.example.org/' });
    return fetch(input);
  };
  const gw = new Gateway(h, '123', 'fixture', () => {}, () => {});
  t.after(() => gw.stop());
  await gw.reply({ id: 'm', peer: 'user' }, 'hi', 1);
  assert.equal(posts, 2);
  assert.equal(h.requests.filter(r => r.url.endsWith('getAppAccessToken')).length, 2);
  gw.start();
  await tick();
  assert.equal(gw.closed, true);
  assert.equal(h.frames.length, 0);
});

test('plugin lifecycle, permissions, settings, end-to-end group reply and cleanup', async t => {
  const h = host();
  let service, stored;
  global.pi = { ...h,
    plugin: { getSettings: async () => ({}), setSettings: async x => { stored = x; } },
    services: { register: s => { service = s; }, unregister: () => {} },
    commands: { register: () => {}, unregister: () => {} },
    models: { list: async () => [{ key: config.model }] },
    agent: { complete: async () => ({ text: 'reply' }) }
  };
  t.after(async () => { await plugin.onUnload(); delete global.pi; });
  await plugin.onLoad();
  assert.equal(service.id, manifest.contributes.services[0].id);
  const payload = { config, secret: 'fake-secret' };
  assert.equal((await plugin.onPanelInvoke('bot.start', payload)).error, 'permission');
  service.start();
  await plugin.onPanelInvoke('bot.start', payload);
  await tick();
  h.emit({ op: 0, t: 'READY', s: 1, d: { session_id: 's' } });
  h.emit({ op: 0, t: group, s: 2, d: event('inbound', 'hello') });
  await tick();
  const last = h.requests.at(-1);
  assert.match(last.url, /\/v2\/groups\/room\/messages$/);
  assert.deepEqual(JSON.parse(last.body), { msg_id: 'inbound', content: 'reply', msg_type: 0, msg_seq: 1 });
  const info = await plugin.onPanelInvoke('bot.init');
  assert.equal(info.sent, 1);
  assert.doesNotMatch(JSON.stringify([info, stored]), /fake-secret|fake-token|hello/);
  service.stop();
  assert.equal(h.events.eventNames().length, 0);
});
