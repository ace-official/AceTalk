/* AceTalk Plaza server: public rooms, live messages, history and who is online.
   Runs on Cloudflare Workers with one Durable Object that keeps everything in its own SQLite database.
   Private AceTalk chats never pass through here. */
import { DurableObject } from 'cloudflare:workers';

const ROOMS = ['general', 'electronics', 'gaming', 'camera', 'music', 'code'];
const MODES = ['online', 'dnd', 'sleep'];
const ID_RE = /^[a-z0-9_]{3,40}$/;
const KEY_RE = /^[A-Za-z0-9_-]{43}$/;
const DAY = 864e5, MIN = 6e4;
const PAGE = 50, KEEP_PER_ROOM = 2000, KEEP_DAYS = 90, MAX_TEXT = 2000;

const enc = new TextEncoder();
const b64 = buf => btoa(String.fromCharCode(...new Uint8Array(buf)));
const clean = (s, max) => String(s ?? '').replace(/[\u0000-\u0008\u000b-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').slice(0, max);
const cleanName = s => clean(s, 40).replace(/[<>"'`\n\t]/g, '').trim();
const emojiOk = e => typeof e === 'string' && e.length > 0 && e.length <= 16 && /^[\p{Extended_Pictographic}\p{Emoji_Modifier}\u{1F1E6}-\u{1F1FF}\u200d\ufe0f]+$/u.test(e);

async function sameText(a, b) {
  const [x, y] = await Promise.all([a, b].map(v => crypto.subtle.digest('SHA-256', enc.encode(String(v)))));
  return crypto.subtle.timingSafeEqual(x, y);
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname !== '/ws') return new Response('AceTalk Plaza', { headers: { 'content-type': 'text/plain' } });
    if ((req.headers.get('Upgrade') || '').toLowerCase() !== 'websocket') return new Response('WebSocket only', { status: 426 });
    const allowed = String(env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
    if (!allowed.includes(req.headers.get('Origin') || '')) return new Response('Not allowed', { status: 403 });
    return env.PLAZA.get(env.PLAZA.idFromName('main')).fetch(req);
  }
};

export class Plaza extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.flood = new WeakMap(); this.newByIp = new Map(); this.codeTries = new Map();
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT);
      CREATE TABLE IF NOT EXISTS members (id TEXT PRIMARY KEY, name TEXT, px TEXT, py TEXT, mode TEXT, since INTEGER, seen INTEGER, admin INTEGER DEFAULT 0, muted INTEGER DEFAULT 0, banned INTEGER DEFAULT 0);
      CREATE TABLE IF NOT EXISTS joined (room TEXT, id TEXT, PRIMARY KEY (room, id)) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS joined_id ON joined (id);
      CREATE TABLE IF NOT EXISTS msgs (seq INTEGER PRIMARY KEY AUTOINCREMENT, room TEXT, uid TEXT, name TEXT, text TEXT, at INTEGER, reply INTEGER, gone INTEGER DEFAULT 0);
      CREATE INDEX IF NOT EXISTS msgs_room ON msgs (room, seq);
      CREATE INDEX IF NOT EXISTS msgs_uid ON msgs (uid, at);
      CREATE TABLE IF NOT EXISTS rx (seq INTEGER, uid TEXT, emoji TEXT, PRIMARY KEY (seq, uid, emoji)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS reports (seq INTEGER, uid TEXT, at INTEGER, PRIMARY KEY (seq, uid)) WITHOUT ROWID;`);
    ctx.blockConcurrencyWhile(async () => {
      // the server's own key: people prove their AceTalk identity key against it
      let k = this.one('SELECT v FROM kv WHERE k = ?', 'key');
      if (!k) {
        const kp = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
        k = { v: JSON.stringify(await crypto.subtle.exportKey('jwk', kp.privateKey)) };
        this.sql.exec('INSERT INTO kv (k, v) VALUES (?, ?)', 'key', k.v);
      }
      const jwk = JSON.parse(k.v); this.pub = { x: jwk.x, y: jwk.y };
      this.priv = await crypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, d: jwk.d }, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
    });
  }

  one(q, ...a) { return this.sql.exec(q, ...a).toArray()[0]; }
  all(q, ...a) { return this.sql.exec(q, ...a).toArray(); }
  at(ws) { return ws.deserializeAttachment() || {}; }
  send(ws, m) { try { ws.send(JSON.stringify(m)); } catch (e) {} }
  err(ws, code, extra) { this.send(ws, { t: 'err', code, ...extra }); }
  cast(m, test) { const s = JSON.stringify(m); for (const ws of this.ctx.getWebSockets()) { const a = this.at(ws); if (a.id && (!test || test(a))) { try { ws.send(s); } catch (e) {} } } }
  socketsOf(id) { return this.ctx.getWebSockets().filter(ws => this.at(ws).id === id); }

  async fetch(req) {
    const ip = req.headers.get('CF-Connecting-IP') || 'local';
    if (this.ctx.getWebSockets(ip).length >= 30) return new Response('Too many connections', { status: 429 });
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server, [ip]);
    const nonce = b64(crypto.getRandomValues(new Uint8Array(24)));
    server.serializeAttachment({ nonce, ip });
    this.send(server, { t: 'hello', nonce, pub: this.pub });
    setTimeout(() => { if (!this.at(server).id) { try { server.close(4001, 'no sign in'); } catch (e) {} } }, 15000);
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, raw) {
    if (typeof raw !== 'string' || raw.length > 16000) return ws.close(1009, 'too big');
    // at most 60 requests in 10 seconds on one connection
    const now = Date.now(); let f = this.flood.get(ws); if (!f || now - f.at > 10000) { f = { at: now, n: 0 }; this.flood.set(ws, f); }
    if (++f.n > 60) return ws.close(4008, 'too fast');
    let m; try { m = JSON.parse(raw); } catch (e) { return; }
    if (!m || typeof m !== 'object') return;
    const a = this.at(ws);
    if (!a.id) { if (m.t === 'auth') await this.auth(ws, a, m); return; }
    const fn = { profile: 'profile', join: 'join', unjoin: 'unjoin', open: 'open', older: 'older', say: 'say', react: 'react', del: 'del', report: 'report', leave: 'leave', admin: 'admin', mod: 'mod', reports: 'reports', resolve: 'resolve' }[m.t];
    if (fn && Object.hasOwn(Plaza.prototype, fn)) await this[fn](ws, a, m);
  }
  webSocketClose(ws) { this.gone(ws); }
  webSocketError(ws) { this.gone(ws); }
  gone(ws) {
    const a = this.at(ws); if (!a.id) return;
    ws.serializeAttachment({}); try { ws.close(1000); } catch (e) {}
    this.sql.exec('UPDATE members SET seen = ? WHERE id = ?', Date.now(), a.id);
    if (!this.socketsOf(a.id).length) this.presence(a.id);
  }

  /* ---------- signing in: the same identity key as private chats, nothing secret is sent ---------- */
  async auth(ws, a, m) {
    if (a.busy) return; ws.serializeAttachment({ ...a, busy: 1 });
    const fail = code => { this.err(ws, code); ws.close(4003, code); };
    const id = String(m.id || ''), p = m.pub || {}, name = cleanName(m.name) || id;
    if (!ID_RE.test(id) || !KEY_RE.test(p.x) || !KEY_RE.test(p.y) || typeof m.mac !== 'string' || m.mac.length > 100) return fail('bad');
    let ok = false;
    try {
      const theirs = await crypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', x: p.x, y: p.y }, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
      const shared = await crypto.subtle.deriveBits({ name: 'ECDH', public: theirs }, this.priv, 256);
      const hk = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
      const key = await crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: enc.encode(a.nonce), info: enc.encode('acetalk-plaza-signin-v1') }, hk, { name: 'HMAC', hash: 'SHA-256', length: 256 }, false, ['verify']);
      ok = await crypto.subtle.verify('HMAC', key, Uint8Array.from(atob(m.mac), c => c.charCodeAt(0)), enc.encode(id));
    } catch (e) {}
    if (!ok) return fail('bad');
    const now = Date.now(); let me = this.one('SELECT * FROM members WHERE id = ?', id);
    if (me && (me.px !== p.x || me.py !== p.y)) return fail('taken');   // the name belongs to another key
    if (me && me.banned) return fail('banned');
    if (!me) {
      const hour = (this.newByIp.get(a.ip) || []).filter(t => now - t < 60 * MIN); if (hour.length >= 20) return fail('slow');
      hour.push(now); this.newByIp.set(a.ip, hour);
      this.sql.exec('INSERT INTO members (id, name, px, py, mode, since, seen) VALUES (?, ?, ?, ?, ?, ?, ?)', id, name, p.x, p.y, 'online', now, now);
    }
    const mode = MODES.includes(m.mode) ? m.mode : 'online';
    this.sql.exec('UPDATE members SET name = ?, mode = ?, seen = ? WHERE id = ?', name, mode, now, id);
    me = this.one('SELECT * FROM members WHERE id = ?', id);
    const old = this.socketsOf(id); if (old.length >= 5) { try { old[0].close(4009, 'too many tabs'); } catch (e) {} }
    const joined = this.all('SELECT room FROM joined WHERE id = ?', id).map(r => r.room);
    ws.serializeAttachment({ ip: a.ip, id, name, mode, admin: me.admin, rooms: joined, open: null });
    this.send(ws, { t: 'ready', id, admin: !!me.admin, joined, rooms: this.roomInfo() });
    this.presence(id);
  }

  /* ---------- people ---------- */
  online() { const o = new Map(); for (const ws of this.ctx.getWebSockets()) { const a = this.at(ws); if (a.id) o.set(a.id, a); } return o; }
  roomInfo() {
    const members = {}, last = {}, on = {};
    for (const r of this.all('SELECT room, COUNT(*) n FROM joined GROUP BY room')) members[r.room] = r.n;
    for (const r of ROOMS) { const l = this.one('SELECT seq FROM msgs WHERE room = ? AND gone = 0 ORDER BY seq DESC LIMIT 1', r); last[r] = l ? l.seq : 0; }
    for (const a of this.online().values()) for (const r of a.rooms || []) on[r] = (on[r] || 0) + 1;
    return ROOMS.map(id => ({ id, members: members[id] || 0, online: on[id] || 0, last: last[id] }));
  }
  person(row, on) { const a = on.get(row.id); return { id: row.id, name: row.name, mode: row.mode, on: !!a, admin: !!row.admin, x: row.px, y: row.py }; }
  presence(id) {
    const row = this.one('SELECT * FROM members WHERE id = ?', id);
    const rooms = row ? this.all('SELECT room FROM joined WHERE id = ?', id).map(r => r.room) : [];
    this.cast({ t: 'pres', who: row ? this.person(row, this.online()) : { id, removed: true }, in: rooms, rooms: this.roomInfo() });
  }
  profile(ws, a, m) {
    const name = cleanName(m.name) || a.id, mode = MODES.includes(m.mode) ? m.mode : 'online';
    if (name === a.name && mode === a.mode) return;
    this.sql.exec('UPDATE members SET name = ?, mode = ? WHERE id = ?', name, mode, a.id);
    for (const s of this.socketsOf(a.id)) s.serializeAttachment({ ...this.at(s), name, mode });
    this.presence(a.id);
  }
  setRooms(id) {
    const rooms = this.all('SELECT room FROM joined WHERE id = ?', id).map(r => r.room);
    for (const s of this.socketsOf(id)) { s.serializeAttachment({ ...this.at(s), rooms }); this.send(s, { t: 'joined', joined: rooms }); }
    this.presence(id);
  }
  join(ws, a, m) { if (!ROOMS.includes(m.room)) return; this.sql.exec('INSERT OR IGNORE INTO joined (room, id) VALUES (?, ?)', m.room, a.id); this.setRooms(a.id); }
  unjoin(ws, a, m) { if (!ROOMS.includes(m.room)) return; this.sql.exec('DELETE FROM joined WHERE room = ? AND id = ?', m.room, a.id); this.setRooms(a.id); }
  // leaving Plaza removes the person and everything they wrote
  leave(ws, a) {
    const seqs = this.all('SELECT seq, room FROM msgs WHERE uid = ? AND gone = 0', a.id);
    this.sql.exec('DELETE FROM rx WHERE uid = ? OR seq IN (SELECT seq FROM msgs WHERE uid = ?)', a.id, a.id);
    this.sql.exec('DELETE FROM reports WHERE uid = ? OR seq IN (SELECT seq FROM msgs WHERE uid = ?)', a.id, a.id);
    this.sql.exec('DELETE FROM msgs WHERE uid = ?', a.id); this.sql.exec('DELETE FROM joined WHERE id = ?', a.id); this.sql.exec('DELETE FROM members WHERE id = ? AND muted < ?', a.id, Date.now());
    if (seqs.length) this.cast({ t: 'del', seqs: seqs.map(s => s.seq) });
    this.send(ws, { t: 'left' });
    for (const s of this.socketsOf(a.id)) { s.serializeAttachment({}); try { s.close(4000, 'left'); } catch (e) {} }
    this.cast({ t: 'pres', who: { id: a.id, removed: true }, in: [], rooms: this.roomInfo() });
  }

  /* ---------- messages ---------- */
  pack(rows) {
    if (!rows.length) return [];
    const ids = rows.map(r => r.seq), rx = {}, marks = ids.map(() => '?').join(',');
    for (const r of this.all(`SELECT seq, uid, emoji FROM rx WHERE seq IN (${marks})`, ...ids)) ((rx[r.seq] ||= {})[r.emoji] ||= []).push(r.uid);
    return rows.map(r => {
      const o = { seq: r.seq, room: r.room, uid: r.uid, name: r.name, text: r.text, at: r.at, rx: rx[r.seq] || {} };
      if (r.reply) { const q = this.one('SELECT seq, uid, name, text, gone FROM msgs WHERE seq = ? AND room = ?', r.reply, r.room); o.reply = q && !q.gone ? { seq: q.seq, uid: q.uid, name: q.name, text: q.text.slice(0, 120) } : { seq: r.reply }; }
      return o;
    });
  }
  page(room, before) { return this.all('SELECT * FROM msgs WHERE room = ? AND gone = 0 AND seq < ? ORDER BY seq DESC LIMIT ?', room, before, PAGE).reverse(); }
  open(ws, a, m) {
    const room = ROOMS.includes(m.room) ? m.room : null; ws.serializeAttachment({ ...a, open: room }); if (!room) return;
    const on = this.online(), rows = this.page(room, Number.MAX_SAFE_INTEGER);
    const people = this.all('SELECT m.* FROM joined j JOIN members m ON m.id = j.id WHERE j.room = ? ORDER BY m.seen DESC LIMIT 400', room);
    const have = new Set(people.map(p => p.id));
    for (const o of on.values()) if ((o.rooms || []).includes(room) && !have.has(o.id)) { const r = this.one('SELECT * FROM members WHERE id = ?', o.id); if (r) people.push(r); }
    this.send(ws, { t: 'room', room, msgs: this.pack(rows), more: rows.length === PAGE, people: people.map(p => this.person(p, on)) });
  }
  older(ws, a, m) {
    if (!ROOMS.includes(m.room) || !Number.isSafeInteger(m.before)) return;
    const rows = this.page(m.room, m.before); this.send(ws, { t: 'older', room: m.room, msgs: this.pack(rows), more: rows.length === PAGE });
  }
  say(ws, a, m) {
    const cid = clean(m.cid, 40), text = clean(m.text, MAX_TEXT + 1).trim(), now = Date.now();
    if (!ROOMS.includes(m.room) || !text) return;
    if (text.length > MAX_TEXT) return this.err(ws, 'long', { cid });
    if (!(a.rooms || []).includes(m.room)) return this.err(ws, 'join', { cid });
    const me = this.one('SELECT * FROM members WHERE id = ?', a.id); if (!me) return;
    if (me.muted > now) return this.err(ws, 'muted', { cid, until: me.muted });
    if (this.one('SELECT COUNT(*) n FROM msgs WHERE uid = ? AND at > ?', a.id, now - 10000).n >= 5) return this.err(ws, 'slow', { cid });
    if (!me.admin && now - me.since < 10 * MIN && /https?:\/\/|www\./i.test(text)) return this.err(ws, 'links', { cid });
    if (this.one('SELECT 1 x FROM msgs WHERE uid = ? AND room = ? AND text = ? AND at > ? LIMIT 1', a.id, m.room, text, now - 30000)) return this.err(ws, 'same', { cid });
    const reply = Number.isSafeInteger(m.reply) && this.one('SELECT 1 x FROM msgs WHERE seq = ? AND room = ? AND gone = 0', m.reply, m.room) ? m.reply : null;
    const row = this.one('INSERT INTO msgs (room, uid, name, text, at, reply) VALUES (?, ?, ?, ?, ?, ?) RETURNING *', m.room, a.id, me.name, text, now, reply);
    const msg = this.pack([row])[0];
    this.send(ws, { t: 'msg', msg, cid });
    const s = JSON.stringify({ t: 'msg', msg });
    for (const o of this.ctx.getWebSockets()) { if (o === ws) continue; const b = this.at(o); if (b.id && (b.open === m.room || (b.rooms || []).includes(m.room))) { try { o.send(s); } catch (e) {} } }
    if (row.seq % 100 === 0) this.trim();
  }
  trim() {
    for (const r of ROOMS) { const c = this.one('SELECT seq FROM msgs WHERE room = ? ORDER BY seq DESC LIMIT 1 OFFSET ?', r, KEEP_PER_ROOM); if (c) this.sql.exec('DELETE FROM msgs WHERE room = ? AND seq <= ?', r, c.seq); }
    this.sql.exec('DELETE FROM msgs WHERE at < ?', Date.now() - KEEP_DAYS * DAY);
    this.sql.exec('DELETE FROM rx WHERE seq NOT IN (SELECT seq FROM msgs)'); this.sql.exec('DELETE FROM reports WHERE seq NOT IN (SELECT seq FROM msgs)');
  }
  live(seq) { return Number.isSafeInteger(seq) ? this.one('SELECT * FROM msgs WHERE seq = ? AND gone = 0', seq) : null; }
  react(ws, a, m) {
    const r = this.live(m.seq); if (!r || !emojiOk(m.emoji) || !(a.rooms || []).includes(r.room)) return;
    const me = this.one('SELECT muted FROM members WHERE id = ?', a.id); if (!me || me.muted > Date.now()) return;
    if (m.on) {
      if (this.one('SELECT COUNT(*) n FROM rx WHERE seq = ? AND uid = ?', r.seq, a.id).n >= 5) return;
      this.sql.exec('INSERT OR IGNORE INTO rx (seq, uid, emoji) VALUES (?, ?, ?)', r.seq, a.id, m.emoji);
    } else this.sql.exec('DELETE FROM rx WHERE seq = ? AND uid = ? AND emoji = ?', r.seq, a.id, m.emoji);
    this.cast({ t: 'rx', seq: r.seq, rx: this.pack([r])[0].rx }, b => b.open === r.room);
  }
  // a deleted message loses its text here too
  erase(seq) { this.sql.exec("UPDATE msgs SET gone = 1, text = '' WHERE seq = ?", seq); this.sql.exec('DELETE FROM rx WHERE seq = ?', seq); this.sql.exec('DELETE FROM reports WHERE seq = ?', seq); this.cast({ t: 'del', seqs: [seq] }); }
  isAdmin(a) { const r = this.one('SELECT admin FROM members WHERE id = ?', a.id); return !!(r && r.admin); }
  del(ws, a, m) { const r = this.live(m.seq); if (r && (r.uid === a.id || this.isAdmin(a))) this.erase(r.seq); }

  /* ---------- keeping the place clean ---------- */
  report(ws, a, m) {
    const r = this.live(m.seq); if (!r || r.uid === a.id) return;
    if (this.one('SELECT COUNT(*) n FROM reports WHERE uid = ? AND at > ?', a.id, Date.now() - DAY).n >= 30) return this.err(ws, 'slow');
    this.sql.exec('INSERT OR IGNORE INTO reports (seq, uid, at) VALUES (?, ?, ?)', r.seq, a.id, Date.now());
    this.send(ws, { t: 'reported' });
    for (const s of this.ctx.getWebSockets()) { const b = this.at(s); if (b.id && b.admin) this.sendReports(s); }
  }
  sendReports(ws) {
    const rows = this.all('SELECT m.*, COUNT(r.uid) n FROM reports r JOIN msgs m ON m.seq = r.seq WHERE m.gone = 0 GROUP BY m.seq ORDER BY n DESC, m.seq DESC LIMIT 100');
    this.send(ws, { t: 'reports', list: rows.map(r => ({ seq: r.seq, room: r.room, uid: r.uid, name: r.name, text: r.text, at: r.at, n: r.n })) });
  }
  reports(ws, a) { if (this.isAdmin(a)) this.sendReports(ws); }
  resolve(ws, a, m) { if (this.isAdmin(a) && Number.isSafeInteger(m.seq)) { this.sql.exec('DELETE FROM reports WHERE seq = ?', m.seq); this.sendReports(ws); } }
  async admin(ws, a, m) {
    const code = String(this.env.ADMIN_CODE || ''), now = Date.now();
    const tries = (this.codeTries.get(a.ip) || []).filter(t => now - t < 60 * MIN);
    if (tries.length >= 5) return this.err(ws, 'slow');
    tries.push(now); this.codeTries.set(a.ip, tries);
    if (code.length < 8 || !(await sameText(code, String(m.code || '').slice(0, 200)))) return this.err(ws, 'code');
    this.codeTries.delete(a.ip);
    this.sql.exec('UPDATE members SET admin = 1 WHERE id = ?', a.id);
    for (const s of this.socketsOf(a.id)) { s.serializeAttachment({ ...this.at(s), admin: 1 }); this.send(s, { t: 'admin' }); this.sendReports(s); }
    this.presence(a.id);
  }
  mod(ws, a, m) {
    if (!this.isAdmin(a)) return;
    const who = this.one('SELECT * FROM members WHERE id = ?', String(m.id || '')); if (!who || who.admin) return;
    if (m.op === 'mute') {
      const until = Date.now() + Math.max(1, Math.min(10080, Number(m.mins) || 60)) * MIN;
      this.sql.exec('UPDATE members SET muted = ? WHERE id = ?', until, who.id);
      for (const s of this.socketsOf(who.id)) this.err(s, 'muted', { until });
    } else if (m.op === 'ban') {
      this.sql.exec('UPDATE members SET banned = 1 WHERE id = ?', who.id); this.sql.exec('DELETE FROM joined WHERE id = ?', who.id);
      for (const r of this.all('SELECT seq FROM msgs WHERE uid = ? AND gone = 0', who.id)) this.erase(r.seq);
      for (const s of this.socketsOf(who.id)) { this.err(s, 'banned'); s.serializeAttachment({}); try { s.close(4003, 'banned'); } catch (e) {} }
      this.cast({ t: 'pres', who: { id: who.id, removed: true }, in: [], rooms: this.roomInfo() });
    } else return;
    this.send(ws, { t: 'done' }); this.sendReports(ws);
  }
}
