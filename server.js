'use strict';
/**
 * Mic Bridge v2
 *  - سيرفر اللعبة يرسل المواقع والحالة والمدى كل ~0.35 ثانية عبر POST /api/sync
 *  - الموقع يتصل عبر WebSocket ويستلم: القريبين، حجم صوت كل واحد، اتجاهه (يمين/يسار)،
 *    هل خلف جدار، مستوى كلامه، وعدد اللي يسمعونك
 *  - الصوت نفسه يمر بين المتصفحات مباشرة (WebRTC)
 */
const express = require('express');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const SECRET = process.env.SHARED_SECRET || '';
const DEFAULT_RANGE = 45;
const STALE_MS = 20000;
const HEAR_WHEN_MUTED = process.env.HEAR_WHEN_MUTED === '1'; // 1 = تسمع القريبين حتى لو مايكك مقفل
const OCCLUDED_VOL = 0.55;                                    // نسبة الصوت لو بينكم جدار

if (!SECRET) console.warn('[!] SHARED_SECRET غير مضبوط: كل طلبات اللعبة ستُرفض');

const app = express();
app.use(express.json({ limit: '512kb' }));
// الملفات مسطحة (بدون مجلد public) ونعرض الصفحتين فقط، عشان ما ينكشف كود السيرفر
app.get(['/', '/index.html'], (_req, res) => res.sendFile(path.join(__dirname, 'index.html')));
app.get('/voices.js', (_req, res) => res.sendFile(path.join(__dirname, 'voices.js')));
app.get('/health', (_req, res) => res.type('text').send('ok'));

const safeEq = (a, b) => {
  const A = Buffer.from(String(a)), B = Buffer.from(String(b));
  return A.length === B.length && crypto.timingSafeEqual(A, B);
};
const send = (ws, obj) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj)); };
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
const r2 = (n) => Math.round(n * 100) / 100;
const pairKey = (a, b) => {
  const x = Number(a), y = Number(b);
  return x < y ? `${x}:${y}` : `${y}:${x}`;
};

const players = new Map(); // jobId:userId -> p
const tokens = new Map();  // token -> key
const jobs = new Map();    // jobId -> { last, occ:Set }

function removePlayer(p, msg) {
  if (p.token) tokens.delete(p.token);
  if (p.ws) {
    send(p.ws, { type: 'error', fatal: true, msg: msg || 'خرجت من اللعبة.' });
    try { p.ws.close(); } catch {}
  }
  players.delete(p.key);
}

function pushState(jobId) {
  const job = jobs.get(jobId);
  const occ = job ? job.occ : new Set();
  const list = [...players.values()].filter((p) => p.jobId === jobId && p.ws && p.ready);
  for (const p of list) p.listeners = 0;

  for (const p of list) {
    const peers = [];
    let nearby = 0;
    for (const q of list) {
      if (q === p) continue;
      const dx = q.pos[0] - p.pos[0], dy = q.pos[1] - p.pos[1], dz = q.pos[2] - p.pos[2];
      const d = Math.hypot(dx, dy, dz);
      const zone = Math.max(p.range, q.range);
      if (d > zone * 1.3) continue; // نبقي الاتصال قليلاً بعد الخروج من المدى

      // p يتكلم -> q يسمع؟
      if (p.active && (q.active || HEAR_WHEN_MUTED) && d < p.range) p.listeners++;

      // q يتكلم -> p يسمع؟
      const occluded = occ.has(pairKey(p.userId, q.userId));
      let vol = 0;
      if (q.active && (p.active || HEAR_WHEN_MUTED) && d < q.range) {
        vol = Math.pow(1 - d / q.range, 1.5);
        if (occluded) vol *= OCCLUDED_VOL;
      }
      if (d < zone) nearby++;

      // اتجاه الصوت (يمين/يسار) حسب اتجاه وجه المستمع
      let pan = 0;
      const hd = Math.hypot(dx, dz);
      if (hd > 1.5) {
        const fl = Math.hypot(p.look[0], p.look[1]) || 1;
        const fx = p.look[0] / fl, fz = p.look[1] / fl;
        const dot = (dx / hd) * -fz + (dz / hd) * fx; // right = (-fz, fx)
        pan = clamp(dot, -1, 1) * Math.min(1, hd / 4) * 0.85;
      }
      peers.push({
        id: q.userId,
        name: q.displayName || q.name,
        vol: r2(vol),
        pan: r2(pan),
        muf: occluded && vol > 0 ? 1 : 0,
        lv: q.active ? r2(q.lastLevel) : 0,
        act: q.active ? 1 : 0,
      });
    }
    p.nearbyCount = nearby;
    p.peerList = peers;
  }
  for (const p of list) {
    send(p.ws, { type: 'state', active: p.active, range: p.range, nearby: p.nearbyCount, listeners: p.listeners, peers: p.peerList });
  }
}

/* ---------- Roblox -> backend ---------- */
app.post('/api/sync', (req, res) => {
  const b = req.body || {};
  if (!SECRET || !safeEq(b.secret || '', SECRET)) return res.status(401).json({ ok: false });

  const jobId = String(b.jobId || 'studio');
  const defRange = clamp(Number(b.maxDistance) || DEFAULT_RANGE, 3, 300);
  jobs.set(jobId, { last: Date.now(), occ: new Set(Array.isArray(b.occ) ? b.occ.map(String) : []) });

  const seen = new Set();
  for (const d of Array.isArray(b.players) ? b.players : []) {
    const userId = String(d.userId);
    const key = `${jobId}:${userId}`;
    seen.add(key);
    let p = players.get(key);
    if (!p) {
      p = {
        key, jobId, userId, ws: null, bound: null, ready: false, peak: 0, lastLevel: 0, active: false,
        token: null, pos: [0, 0, 0], look: [0, -1], range: defRange, listeners: 0, nearbyCount: 0, peerList: [],
      };
      players.set(key, p);
    }
    p.name = String(d.name || '');
    p.displayName = String(d.displayName || d.name || '');
    p.pos = [Number(d.x) || 0, Number(d.y) || 0, Number(d.z) || 0];
    const lx = Number(d.lx) || 0, lz = Number(d.lz) || 0;
    p.look = lx === 0 && lz === 0 ? [0, -1] : [lx, lz];
    p.range = clamp(Number(d.range) || defRange, 3, 300);
    p.active = !!d.active;
    if (!p.active) { p.lastLevel = 0; }

    if (typeof d.token === 'string' && d.token && d.token !== p.token) {
      if (p.token) tokens.delete(p.token);
      p.token = d.token;
      tokens.set(d.token, key);
      p.bound = null; p.ready = false; p.peak = 0;
      if (p.ws) {
        send(p.ws, { type: 'error', fatal: true, msg: 'تم إنشاء رابط جديد من اللعبة. استخدم الرابط الجديد.' });
        try { p.ws.close(); } catch {}
        p.ws = null;
      }
    }
  }
  for (const p of [...players.values()]) if (p.jobId === jobId && !seen.has(p.key)) removePlayer(p);

  pushState(jobId);

  const out = {};
  for (const p of players.values()) {
    if (p.jobId !== jobId) continue;
    out[p.userId] = {
      linked: !!p.ws,
      ready: !!(p.ws && p.ready),
      level: p.active ? r2(p.peak) : 0,
      listeners: p.listeners || 0,
    };
    p.peak = 0;
  }
  res.json({ ok: true, players: out });
});

/* ---------- Website helpers ---------- */
app.get('/api/link/:token', (req, res) => {
  const key = tokens.get(String(req.params.token));
  const p = key && players.get(key);
  if (!p) return res.status(404).json({ ok: false });
  res.json({ ok: true, name: p.name, displayName: p.displayName, userId: p.userId });
});

app.get('/api/ice', (_req, res) => {
  const iceServers = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }];
  if (process.env.TURN_URL) {
    iceServers.push({
      urls: process.env.TURN_URL.split(','),
      username: process.env.TURN_USER || '',
      credential: process.env.TURN_PASS || '',
    });
  }
  res.json({ iceServers });
});

/* ---------- WebSocket (website <-> backend) ---------- */
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 64 * 1024 });

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  let p = null;

  ws.on('message', (raw) => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }

    if (m.type === 'bind') {
      const key = tokens.get(String(m.token || ''));
      const q = key && players.get(key);
      if (!q) return send(ws, { type: 'error', fatal: true, msg: 'الرابط غير صالح أو انتهى. اضغط زر المايك في اللعبة وخذ رابط جديد.' });
      const cid = String(m.clientId || '').slice(0, 64);
      if (q.bound && q.bound !== cid) return send(ws, { type: 'error', fatal: true, msg: 'هذا الرابط مرتبط بجهاز آخر. اطلب رابطاً جديداً من اللعبة.' });
      q.bound = cid;
      if (q.ws && q.ws !== ws) {
        send(q.ws, { type: 'error', fatal: true, msg: 'فُتح الموقع من مكان آخر.' });
        try { q.ws.close(); } catch {}
      }
      q.ws = ws; q.ready = false; p = q;
      return send(ws, { type: 'bound', name: q.name, displayName: q.displayName, userId: q.userId });
    }

    if (!p || players.get(p.key) !== p) return;

    if (m.type === 'ready') p.ready = true;
    else if (m.type === 'level') {
      if (p.active) {
        const v = clamp(Number(m.v) || 0, 0, 1);
        p.lastLevel = v;
        p.peak = Math.max(p.peak, v);
      }
    } else if (m.type === 'signal') {
      const t = players.get(`${p.jobId}:${String(m.to)}`);
      if (t && t.ws && t.ready) send(t.ws, { type: 'signal', from: p.userId, data: m.data });
    }
  });

  ws.on('close', () => {
    if (p && p.ws === ws) { p.ws = null; p.ready = false; p.peak = 0; p.lastLevel = 0; }
  });
});

setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    try { ws.ping(); } catch {}
  }
}, 30000);

setInterval(() => {
  const now = Date.now();
  for (const [jobId, j] of jobs) {
    if (now - j.last < STALE_MS) continue;
    for (const p of [...players.values()]) if (p.jobId === jobId) removePlayer(p, 'سيرفر اللعبة انتهى.');
    jobs.delete(jobId);
  }
}, 5000);

server.listen(PORT, () => console.log(`Mic Bridge v2 يعمل على المنفذ ${PORT}`));
