'use strict';

const API = 'https://api.bot.qq.com';
const WS_EVENTS = ['message', 'close', 'error'];

// Only expose controlled error labels and numeric status codes to the panel.
class Failure extends Error {
  constructor(label, code = 0, fatal = false) {
    super(label);
    this.label = label;
    this.number = Number.isSafeInteger(code) ? code : 0;
    this.fatal = fatal;
  }
}

class Gateway {
  constructor(pi, appId, secret, report, receive) {
    this.pi = pi;
    this.appId = appId;
    this.secret = secret;
    this.report = report;
    this.receive = receive;
    this.seq = null;
    this.failures = 0;
    this.closed = false;
    this.listener = event => {
      if (this.closed) return;
      // HELLO can arrive before the host resolves connect().
      if (this.opening && this.early.length < 8) this.early.push(event);
      else this.handle(event);
    };
  }

  start() {
    for (const type of WS_EVENTS) this.pi.events.on(`net:websocket:${type}`, this.listener);
    void this.connect();
  }

  async request(path, body, token) {
    if (this.closed) throw new Failure('stopped');
    const headers = { 'Content-Type': 'application/json', 'User-Agent': 'PiQQBot/0.2.0' };
    if (token) headers.Authorization = `QQBot ${token}`;
    const res = await this.pi.net.fetch({ url: API + path, method: body ? 'POST' : 'GET',
      headers, body: body && JSON.stringify(body), redirect: 'error', timeoutMs: 12000 });
    let data;
    try { data = JSON.parse(res.bodyText); } catch { data = null; }
    const code = Number(data?.code) || 0;
    if (res.status < 200 || res.status >= 300 || code || !data) {
      const denied = [400, 401, 403].includes(res.status);
      const invalid = !token && (denied || (res.status === 200 && code));
      const error = new Failure(invalid ? 'credentials' : 'api', code || res.status, invalid);
      error.status = res.status;
      throw error;
    }
    return data;
  }

  async token() {
    if (this.cached && Date.now() < this.renewAt) return this.cached;
    if (!this.refresh) {
      this.refresh = this.request('/app/getAppAccessToken', { appId: this.appId, clientSecret: this.secret })
        .then(data => {
          if (this.closed) throw new Failure('stopped');
          if (typeof data.access_token !== 'string' || !data.access_token) throw new Failure('credentials', 0, true);
          this.cached = data.access_token;
          this.renewAt = Date.now() + (Number(data.expires_in) || 7200) * 900;
          return this.cached;
        }).finally(() => { this.refresh = null; });
    }
    return this.refresh;
  }

  async api(path, body) {
    const token = await this.token();
    try { return await this.request(path, body, token); }
    catch (err) {
      // Only retry an explicit authentication rejection, never a timed-out POST.
      if (err.status !== 401) throw err;
      if (this.cached === token) this.cached = null;
      return this.request(path, body, await this.token());
    }
  }

  reply(msg, content, seq) {
    const type = msg.group ? 'groups' : 'users';
    return this.api(`/v2/${type}/${encodeURIComponent(msg.peer)}/messages`, {
      msg_id: msg.id, msg_type: 0, msg_seq: seq, content
    });
  }

  async connect() {
    if (this.closed) return;
    this.report('connecting');
    try {
      const { url } = await this.api('/gateway');
      if (this.closed) return;
      const dest = new URL(url);
      if (dest.protocol !== 'wss:' || !/(^|\.)(bot|sgroup)\.qq\.com$/.test(dest.hostname)
          || dest.username || dest.password || dest.port) throw new Failure('domain', 0, true);
      this.opening = true;
      this.early = [];
      const { socketId } = await this.pi.net.websocket.connect({ url: dest.href, timeoutMs: 15000 });
      if (this.closed) return this.release(socketId);
      this.opening = false;
      this.socket = socketId;
      this.watchdog = setTimeout(() => this.retry(new Failure('timeout')), 20000);
      for (const event of this.early) this.handle(event);
      this.early = [];
    } catch (err) {
      this.opening = false;
      this.retry(err);
    }
  }

  send(op, d) {
    const socketId = this.socket;
    this.pi.net.websocket.send({ socketId, data: JSON.stringify({ op, d }) })
      .catch(err => { if (socketId === this.socket) this.retry(err); });
  }

  handle(event) {
    if (!this.socket || event.socketId !== this.socket || this.closed) return;
    if (event.type !== 'message') {
      const code = event.code;
      if ([4004, 4006, 4007, 4009].includes(code)) this.forgetSession();
      if (code === 4004) this.cached = null;
      return this.retry(new Failure('socket', code, [4914, 4915].includes(code)));
    }
    let frame;
    try { frame = JSON.parse(typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString()); }
    catch { return; }
    if (!frame) return;
    const { op, s, t, d } = frame;
    if (op === 10 && !this.beat) {
      const ms = d?.heartbeat_interval;
      if (!Number.isInteger(ms) || ms < 1000 || ms > 300000) return this.retry(new Failure('heartbeat'));
      const token = `QQBot ${this.cached}`;
      if (this.session && this.seq !== null) this.send(6, { token, session_id: this.session, seq: this.seq });
      else this.send(2, { token, intents: 1 << 25, shard: [0, 1] });
      this.pendingAck = false;
      this.beat = setInterval(() => {
        if (this.pendingAck) return this.retry(new Failure('heartbeat'));
        this.pendingAck = true;
        this.send(1, this.seq);
      }, ms);
    } else if (op === 11) this.pendingAck = false;
    else if (op === 1) this.send(1, this.seq);
    else if (op === 7 || op === 9) {
      if (op === 9) this.forgetSession();
      this.retry(new Failure('socket', op));
    } else if (op === 0) {
      if (Number.isInteger(s)) this.seq = s;
      if (t === 'READY' || t === 'RESUMED') {
        if (t === 'READY') this.session = d?.session_id;
        clearTimeout(this.watchdog);
        this.failures = 0;
        this.report('online');
      } else this.receive(t, d);
    }
  }

  forgetSession() { this.session = null; this.seq = null; }

  release(socketId) {
    if (socketId) this.pi.net.websocket.close({ socketId, code: 1000 }).catch(() => {});
  }

  disconnect() {
    clearTimeout(this.watchdog);
    clearInterval(this.beat);
    this.beat = null;
    const socketId = this.socket;
    this.socket = null;
    this.release(socketId);
  }

  retry(err) {
    if (this.closed || this.timer) return;
    this.disconnect();
    const fail = err instanceof Failure ? err : new Failure(err.code === 'PERMISSION_DENIED' ? 'permission' : 'network', 0, err.code === 'PERMISSION_DENIED');
    if (fail.fatal) {
      this.stop();
      this.report('failed', fail);
      return;
    }
    const delay = fail.number === 4008 || err.status === 429 ? 60 : Math.min(60, 3 * 2 ** this.failures++);
    this.report('retrying', fail, delay);
    this.timer = setTimeout(() => { this.timer = null; void this.connect(); }, delay * 1000);
  }

  stop() {
    this.closed = true;
    this.secret = this.cached = null;
    this.forgetSession();
    clearTimeout(this.timer);
    this.disconnect();
    for (const type of WS_EVENTS) this.pi.events.off(`net:websocket:${type}`, this.listener);
  }
}

module.exports = { Gateway, Failure };
