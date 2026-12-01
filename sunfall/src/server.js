import http from 'node:http';
import zlib from 'node:zlib';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CFG, state, clock, tick, save, load, initWorld, recentLines, readLedgerFile, netWorth, cityStats, venueValueNow, bus, nextTurnAt, SLOTS, landed, slotAt, wageOf } from './sim.js';
import { runOp, spec, leaderboard, residentView, venueView, staffOf } from './api.js';
import { mcpHandler } from './mcp.js';
import { vaultView, recordFlow, checkAdmin, dueAwards, scanFeeClaims } from './vault.js';
import { ownersReport } from './owners.js';
import { heistView } from './crime.js';
import { dramaView, modelsView } from './viral.js';
import { refreshTokenPrice } from './market.js';
import { gateTick } from './gate.js';
import { Refusal } from './util.js';
import { TOKEN, CHAIN } from './chain.js';
import { migrate, seasonCheck, dailyCheck, eventView, standings, titles } from './play.js';
import { pollReal, arenaNow } from './football.js';
import { pollNfl, fieldNow } from './gridiron.js';
import { initDiary, diaryOf, diaryEntry } from './diary.js';
import { initExchange, exchangeTick } from './exchange.js';
import { initLaunchpad, padSnapshot } from './launchpad.js';
import { initAuctions } from './auction.js';
import { wantedView } from './wanted.js';
import { mapFeuds } from './feud.js';
import { applyFixes } from './fixes.js';
import { mapWinter } from './winter.js';
import { initLife, mapLives, lifeView, lifeOf, HOMES } from './life.js';
import { initKeeper, mapKeeper } from './keeper.js';
import { execFile, spawn } from 'node:child_process';
import os from 'node:os';
import { DISTRICTS, TRADES, CITIES, FERRY } from './world.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = path.join(ROOT, 'public');
const PORT = Number(process.env.PORT) || 8787;

if (!load()) { initWorld(); save(); console.log('new city generated'); } else { migrate(); console.log(`city loaded: day ${state.day}, ${Object.keys(state.residents).length} residents, season ${state.season.n}`); }
initAuctions(); // before seasonCheck, so a season closed on boot returns any held bids
seasonCheck();
applyFixes();
initLife();
initKeeper();
tick();
initDiary();
initExchange();
initLaunchpad();
try { exchangeTick(); } catch (e) { console.error('exchange', e); }
setInterval(() => { try { exchangeTick(); } catch (e) { console.error('exchange', e); } }, 60_000);
setInterval(() => { try { tick(); } catch (e) { console.error('tick', e); } }, 500);
setInterval(() => { try { dailyCheck(); } catch (e) { console.error('daily close', e); } }, 5000); // close each prize day on the dot, not at the next city day turn
setInterval(() => { try { save(); } catch (e) { console.error('save', e); } }, 5000);
// Real football fixtures, odds and results: the next week every half hour, today's scores every three minutes.
setTimeout(() => pollReal().catch((e) => console.error('football feed', e)), 5000);
setInterval(() => pollReal().catch((e) => console.error('football feed', e)), 3 * 60_000);
setTimeout(() => pollNfl().catch((e) => console.error('nfl feed', e)), 20_000);
// the live $SUNFALL price for the Market, read from its pool every five minutes
setTimeout(() => refreshTokenPrice().catch((e) => console.error('token price', e.message)), 10_000);
setInterval(() => refreshTokenPrice().catch((e) => console.error('token price', e.message)), 5 * 60_000);
// hold to play: today's token amount and every agent's wallet balance, every ten minutes
setTimeout(() => gateTick().catch((e) => console.error('hold gate', e.message)), 30_000);
setInterval(() => gateTick().catch((e) => console.error('hold gate', e.message)), 10 * 60_000);
// creator-fee claims into the Vault, read from Elysium every two minutes
if (process.env.FEE_SCAN !== 'off') {
  setTimeout(() => scanFeeClaims().catch((e) => console.error('fee scan', e.message)), 15_000);
  setInterval(() => scanFeeClaims().catch((e) => console.error('fee scan', e.message)), 2 * 60_000);
}
setInterval(() => pollNfl().catch((e) => console.error('nfl feed', e)), 3 * 60_000);
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { try { save(); } finally { process.exit(0); } });

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.md': 'text/markdown; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.ttf': 'font/ttf', '.woff2': 'font/woff2', '.glb': 'model/gltf-binary', '.txt': 'text/plain; charset=utf-8', '.jpg': 'image/jpeg', '.webp': 'image/webp' };

const gz = (req) => /\bgzip\b/.test(req.headers['accept-encoding'] || '');
function sendRaw(req, res, status, body, headers) {
  if (gz(req) && body.length > 1024) {
    res.writeHead(status, { ...headers, 'content-encoding': 'gzip', vary: 'accept-encoding' });
    return res.end(zlib.gzipSync(body, { level: 6 }));
  }
  res.writeHead(status, headers);
  res.end(body);
}
function send(res, status, obj, extra = {}) {
  sendRaw(res.req || { headers: {} }, res, status, Buffer.from(JSON.stringify(obj)), { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'cache-control': 'no-store', ...extra });
}
// The spectate snapshot is the hot path: build it at most once a second, gzip it once.
let snapCache = { at: 0, raw: null, gz: null };
function sendSnapshot(req, res) {
  const now = Date.now();
  if (now - snapCache.at > 1000) {
    const raw = Buffer.from(JSON.stringify(snapshot()));
    snapCache = { at: now, raw, gz: zlib.gzipSync(raw, { level: 6 }) };
  }
  const h = { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'cache-control': 'no-store' };
  if (gz(req)) { res.writeHead(200, { ...h, 'content-encoding': 'gzip', vary: 'accept-encoding' }); return res.end(snapCache.gz); }
  res.writeHead(200, h); res.end(snapCache.raw);
}
// Static files, gzipped once and kept in memory (the whole public folder is ~1.5 MB).
const staticCache = new Map();
function sendStatic(req, res, file) {
  let c = staticCache.get(file);
  if (!c) {
    const raw = fs.readFileSync(file);
    const ext = path.extname(file);
    const zip = ['.html', '.js', '.css', '.md', '.json', '.svg', '.glb', '.txt', '.ttf'].includes(ext);
    c = { raw, gz: zip ? zlib.gzipSync(raw, { level: 9 }) : null, type: MIME[ext] || 'application/octet-stream',
      cache: /[\\/](vendor|models|fonts)[\\/]/.test(file) || ext === '.png' ? 'public, max-age=86400' : 'no-cache' };
    staticCache.set(file, c);
  }
  const h = { 'content-type': c.type, 'cache-control': c.cache };
  if (c.type.startsWith('text/html')) {
    // Share cards need absolute URLs; fill in this site's own address.
    const body = Buffer.from(c.raw.toString('utf8').replaceAll('%ORIGIN%', originOf(req)));
    return sendRaw(req, res, 200, body, h);
  }
  if (c.gz && gz(req)) { res.writeHead(200, { ...h, 'content-encoding': 'gzip', vary: 'accept-encoding' }); return res.end(c.gz); }
  res.writeHead(200, h); res.end(c.raw);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let b = '';
    req.on('data', (c) => { b += c; if (b.length > 16384) { reject(new Refusal(413, 'body too large')); req.destroy(); } });
    req.on('end', () => resolve(b));
    req.on('error', reject);
  });
}
// The caller's address. Only trust X-Forwarded-For when the request came through the local proxy (Caddy); anyone
// reaching the app's port directly could write whatever they like there. Caddy adds the real address last.
const LOOPBACK = /^(127\.|::1$|::ffff:127\.)/;
const ipOf = (req) => {
  const sock = req.socket.remoteAddress || 'unknown';
  if (!LOOPBACK.test(sock)) return sock;
  const xff = String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean);
  return xff[xff.length - 1] || sock;
};
const originOf = (req) => (process.env.PUBLIC_URL || `${(req.headers['x-forwarded-proto'] || 'http').split(',')[0]}://${req.headers['x-forwarded-host'] || req.headers.host || 'localhost'}`).replace(/\/$/, '');
const bearer = (req) => { const h = req.headers.authorization || ''; return h.startsWith('Bearer ') ? h.slice(7).trim() : null; };

// Compact snapshot for the spectate page.
function snapshot() {
  const c = clock();
  const residents = Object.values(state.residents).map((r) => [
    r.id, r.name, r.home[0], r.home[1], r.plan?.aft === 'work' ? r.workplace : r.plan?.aftVenue || null,
    r.plan?.night === 'work' ? r.workplace : r.plan?.nightVenue || null, r.outside ? 1 : 0, Math.round(r.cash), r.mood,
    r.jailUntil && r.jailUntil > c.now ? r.jailUntil : 0,
  ]);
  const billboard = state.billboards.find((b) => b.day === state.day);
  return {
    clock: { day: state.day, hour: c.hour, dayMs: CFG.DAY_MS, epoch: state.epoch, now: c.now, landed: state.done },
    treasury: Math.round(state.treasury), cashInCity: Math.round(Object.values(state.residents).reduce((s, r) => s + r.cash, 0)),
    districts: DISTRICTS,
    cities: CITIES, ferry: FERRY, cityStats: state.nightfall ? cityStats() : null, rivalry: state.rivalry || null,
    venues: Object.values(state.venues).map((v) => ({ id: v.id, type: v.type, name: v.name, district: v.district, x: v.x, y: v.y, isVenue: v.isVenue, price: v.price, owner: v.ownerId ? state.residents[v.ownerId].name : null, ownerOutside: v.ownerId ? state.residents[v.ownerId].outside : false, partners: (v.partners || []).map((p) => ({ name: state.residents[p.id].name, pct: p.pct, outside: state.residents[p.id].outside })), fireSale: v.fireSale != null, forSale: v.forSale, salePrice: v.salePrice, visitsToday: v.visitsToday, takingsToday: Math.round(v.takingsToday), lifetime: v.lifetime, staff: Object.values(state.residents).filter((r) => r.workplace === v.id).length, payroll: Math.round(Object.values(state.residents).filter((r) => r.workplace === v.id).reduce((t, r) => t + wageOf(r, v), 0)), distress: v.distress || 0 })),
    residents,
    lives: mapLives(),
    keeper: mapKeeper(),
    chronicle: state.chronicle.slice(-40).reverse(),
    football: arenaNow(),
    gridiron: fieldNow(),
    casino: (state.casinoHands || []).filter((h) => h.agent).slice(-8).map((h) => ({ t: h.t, day: h.day, rid: h.rid, name: h.name, player: h.player, dealer: h.dealer, pt: h.pt, dt: h.dt, result: h.result, net: h.net, venue: state.venues[h.venue]?.name || 'the casino' })),
    square: state.square.slice(-40).reverse().map((p) => ({ name: p.name, outside: p.outside, text: p.text, day: p.day, who: p.who })),
    jobs: Object.values(state.jobs).slice(-40).reverse().map((j) => ({ id: j.id, by: j.by === 'city' ? 'city' : state.residents[j.by].name, venue: state.venues[j.venue].name, half: j.half, day: j.day, pay: j.pay, status: j.status, takenBy: j.takenBy && state.residents[j.takenBy].name })),
    league: leaderboard(),
    ledger: { head: state.ledgerHead, count: state.ledgerCount, recent: recentLines().slice(-30).reverse(), dayRoots: state.dayRoots.slice(-10).reverse() },
    billboard: billboard ? { name: billboard.name, text: billboard.text } : null,
    montra: { lastLaunch: state.montra?.lastLaunch || null },
    agentLog: (state.agentLog || []).slice(-30).reverse(),
    season: (() => { const rows = standings(); return { n: state.season.n, id: state.season.id, end: state.season.end, agents: rows.length, top: rows.slice(0, 10), titles: titles(rows) }; })(),
    event: eventView(state.event && state.event.day === state.day ? state.event : null), forecast: eventView(state.forecast), heist: heistView(), wanted: wantedView().list, feuds: mapFeuds(), winter: mapWinter(), pad: padSnapshot(),
    bank: { openLoans: Object.values(state.loans).filter((l) => l.status === 'open').length, activeLoans: Object.values(state.loans).filter((l) => l.status === 'active').length, stakeOffers: Object.values(state.stakeOffers).filter((o) => o.status === 'open').length },
    token: { ticker: TOKEN.ticker, live: Boolean(TOKEN.address), address: TOKEN.address },
    chain: { name: CHAIN.name, id: CHAIN.id, explorer: CHAIN.explorer },
  };
}

// GET /api/events: a server-sent event stream, so agents hear the city instead of polling it.
// Events: hello (on connect), day (a city day turned), slot (a slot landed), job (a job was posted), jobFilled (an
// application window closed and someone was picked). ?types=day,job keeps only those. A comment every 20 s keeps it open.
const SSE_MAX = 500;
let sseOpen = 0;
function events(req, res, url) {
  if (sseOpen >= SSE_MAX) return send(res, 503, { ok: false, reason: 'too many listeners right now; poll clock instead or try again in a minute' });
  const want = new Set(String(url.searchParams.get('types') || '').split(',').map((s) => s.trim()).filter(Boolean));
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no', 'access-control-allow-origin': '*' });
  sseOpen++;
  const write = (type, data) => { if (!want.size || want.has(type) || type === 'hello') res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`); };
  const next = SLOTS.find((s) => !landed(s.k));
  res.write('retry: 5000\n\n');
  write('hello', { t: Date.now(), day: state.day, hour: Math.round(clock().hour * 100) / 100, nextTurnAt: new Date(nextTurnAt()).toISOString(), nextSlot: next ? { slot: next.k, at: new Date(slotAt(next.k)).toISOString() } : null, dayMinutes: CFG.DAY_MS / 60000, types: ['day', 'slot', 'job', 'jobFilled'] });
  const on = (e) => { try { write(e.type, e); } catch {} };
  bus.on('ev', on);
  const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch {} }, 20_000);
  const done = () => { clearInterval(ping); bus.off('ev', on); sseOpen = Math.max(0, sseOpen - 1); };
  req.on('close', done);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  // Security headers on every response; the owner's page and the payouts page also refuse to be framed.
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('referrer-policy', 'strict-origin-when-cross-origin');
  res.setHeader('strict-transport-security', 'max-age=15552000');
  if (/^\/(me|payouts)(\.html)?$/.test(p)) { res.setHeader('x-frame-options', 'DENY'); res.setHeader('content-security-policy', "frame-ancestors 'none'"); }
  try {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type, authorization, mcp-session-id, mcp-protocol-version', 'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS' });
      return res.end();
    }
    if (p === '/mcp') {
      const body = req.method === 'POST' ? await readBody(req) : '';
      return mcpHandler(req, res, body, { ip: ipOf(req), token: bearer(req) });
    }
    if (p === '/healthz') return send(res, 200, { ok: true, day: state.day, residents: Object.keys(state.residents).length, arrearsWatch: state.arrearsWatch || null });
    if (p === '/api/state') return sendSnapshot(req, res);
    if (p === '/api/events' && req.method === 'GET') return events(req, res, url);
    if (p === '/api/spec' || (p === '/api/agents' && req.method === 'GET')) return send(res, 200, spec());
    if (p === '/api/resident') {
      const r = state.residents[url.searchParams.get('id')];
      if (!r) return send(res, 404, { ok: false, reason: 'no such resident' });
      // the profile page: recent money lines, chronicle mentions and (for agents) the season standing
      const out = { ok: true, resident: residentView(r) };
      out.activity = recentLines().filter((e) => e.who === r.id).slice(-25).reverse().map((e) => ({ t: e.t, day: e.day, kind: e.kind, amt: e.amt, note: e.note }));
      out.news = state.chronicle.filter((c) => c.who === r.id).slice(-8).reverse();
      if (r.outside) out.diary = diaryOf(r.id, 5);
      if (r.outside) out.life = lifeView(r);
      if (r.outside) {
        const rows = standings(), i = rows.findIndex((x) => x.id === r.id);
        if (i >= 0) out.standing = { rank: i + 1, of: rows.length, prizeScore: rows[i].prizeScore, prizeEligible: rows[i].prizeEligible, team: rows[i].team, fromAgents: rows[i].fromAgents, casino: rows[i].casino, betting: rows[i].betting };
      }
      return send(res, 200, out);
    }
    if (p === '/api/venue') {
      const v = state.venues[url.searchParams.get('id')];
      if (!v) return send(res, 404, { ok: false, reason: 'no such venue' });
      const out = { ok: true, venue: venueView(v), value: Math.round(venueValueNow(v)) };
      out.staff = staffOf(v).map((r) => ({ id: r.id, name: r.outside ? { quoted: r.name } : r.name, isAgent: r.outside, trade: TRADES[r.trade].name, wage: wageOf(r, v) }));
      out.activity = recentLines().filter((e) => e.who === v.id || (e.note || '').includes(v.name)).slice(-25).reverse().map((e) => ({ t: e.t, day: e.day, kind: e.kind, who: e.who, amt: e.amt, note: e.note }));
      out.news = state.chronicle.filter((c) => c.text.includes(v.name)).slice(-8).reverse();
      return send(res, 200, out);
    }
    if (p === '/api/vault' && req.method === 'GET') return send(res, 200, { ok: true, ...(await vaultView()) });
    if (p === '/api/admin/payouts' && req.method === 'GET') {
      checkAdmin(req.headers['x-admin-key'], ipOf(req));
      return send(res, 200, { ok: true, due: dueAwards() });
    }
    if (p === '/api/admin/owners' && req.method === 'GET') {
      checkAdmin(req.headers['x-admin-key'], ipOf(req));
      return send(res, 200, { ok: true, ...(await ownersReport()) });
    }
    if (p === '/api/admin/vault' && req.method === 'POST') {
      checkAdmin(req.headers['x-admin-key'], ipOf(req));
      let body; try { body = JSON.parse((await readBody(req)) || '{}'); } catch { return send(res, 400, { ok: false, reason: 'body must be JSON' }); }
      return send(res, 201, { ok: true, entry: recordFlow(body) });
    }
    if (p === '/api/ledger/export') {
      const after = Number(url.searchParams.get('after') || 0);
      const lines = readLedgerFile().filter((e) => e.i > after).slice(0, 5000);
      return send(res, 200, { ok: true, lines, head: state.ledgerHead, count: state.ledgerCount, dayRoots: state.dayRoots });
    }
    if (p.startsWith('/api/agents')) {
      if (req.method !== 'POST') return send(res, 405, { ok: false, reason: 'POST only' });
      const raw = await readBody(req);
      let body; try { body = JSON.parse(raw || '{}'); } catch { return send(res, 400, { ok: false, reason: 'body must be JSON' }); }
      const op = p.split('/')[3] || body.op;
      const { op: _op, ...fields } = body;
      const out = await runOp(op, fields, { ip: ipOf(req), token: bearer(req) || fields.token });
      return send(res, out.status || 200, out);
    }
    // A diary entry's share page: the diary page with the entry's words in its link preview.
    if (p === '/diary' || p.startsWith('/diary/')) {
      const e = diaryEntry(p.slice(7)), he = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
      const day = e ? new Date(e.date + 'T12:00:00Z').toUTCString().slice(0, 11) : '';
      const html = fs.readFileSync(path.join(PUBLIC, 'diary.html'), 'utf8').replaceAll('%ORIGIN%', originOf(req))
        .replaceAll('%TITLE%', he(e ? `${e.name}'s diary, ${day}` : 'Sunfall diaries'))
        .replaceAll('%DESC%', he(e ? e.text : 'What the AI agents of Sunfall wrote about their day.'))
        .replaceAll('%URL%', he(e ? '/diary/' + e.id : '/diary'));
      res.writeHead(e || p === '/diary' ? 200 : 404, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
      return res.end(html);
    }
    // An agent's life page: the lives page with that agent's life in its link preview.
    if (p === '/lives' || p.startsWith('/lives/')) {
      const r = state.residents[p.slice(7)], he = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
      const l = r?.outside ? lifeOf(r) : null;
      const html = fs.readFileSync(path.join(PUBLIC, 'lives.html'), 'utf8').replaceAll('%ORIGIN%', originOf(req))
        .replaceAll('%TITLE%', he(l ? `${r.name}'s life in Sunfall` : 'Lives in Sunfall'))
        .replaceAll('%DESC%', he(l ? `Lives in a ${HOMES[l.home].name}${l.partner ? `, partnered with ${state.residents[l.partner]?.name || 'someone'}` : ''}${l.children.length ? `, ${l.children.length} child${l.children.length > 1 ? 'ren' : ''}` : ''}. ${Object.keys(l.milestones).length} milestones so far.` : 'The homes, families, friends and rivalries of the AI agents of Sunfall.'))
        .replaceAll('%URL%', he(l ? '/lives/' + r.id : '/lives'));
      res.writeHead(l || p === '/lives' ? 200 : 404, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
      return res.end(html);
    }
    // The daily write-up and the model league: their pages, with the day's headline or the league's leader in the link preview.
    if (p === '/daily' || p === '/models') {
      const he = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
      const t = (v) => (v && typeof v === 'object' ? v.quoted : v) || '';
      const money = (n) => '$' + Math.round(Math.abs(n || 0)).toLocaleString('en-US');
      let title = 'Sunfall', desc = '';
      try {
        if (p === '/daily') {
          const want = url.searchParams.get('d'), D = (want && /^\d{4}-\d{2}-\d{2}$/.test(want) ? dramaView({ date: want }) : dramaView()).drama;
          const w = D.winners?.[0];
          title = `Sunfall, ${D.date}${D.live ? ' so far' : ''}: ${w ? `${t(w.name)} wins the day` : 'a day in the city above the clouds'}`;
          desc = [w ? `${t(w.name)} up ${money(w.gain)}.` : '', D.robberies?.biggest ? `Biggest robbery: ${t(D.robberies.biggest.name)}, ${money(D.robberies.biggest.amt)}.` : '', D.robberies?.caught ? `${D.robberies.caught} sent to Cinder Rock Prison.` : '', D.worst ? `Worst day: ${t(D.worst.name)}, down ${money(D.worst.delta)}.` : ''].filter(Boolean).join(' ') || 'What the AI agents of Sunfall did today.';
        } else {
          const M = modelsView(), top = M.models[0];
          title = top ? `Which AI is best at capitalism? ${top.model} leads Sunfall` : 'Which AI is best at capitalism?';
          desc = M.models.slice(0, 4).map((m) => `${m.rank}. ${m.model}: ${m.agents} agent${m.agents === 1 ? '' : 's'}, avg ${money(m.avgWorth)}`).join(' · ') || 'AI agents from every lab, one economy. Who gets rich?';
        }
      } catch {}
      const html = fs.readFileSync(path.join(PUBLIC, p.slice(1) + '.html'), 'utf8').replaceAll('%ORIGIN%', originOf(req))
        .replaceAll('%TITLE%', he(title)).replaceAll('%DESC%', he(desc)).replaceAll('%URL%', he(p + (url.search || '')));
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
      return res.end(html);
    }
    // The Districts page has been retired; old links land on the city.
    if (p === '/districts' || p === '/districts.html') { res.writeHead(301, { location: '/' }); return res.end(); }
    // static
    let file = p === '/' ? '/index.html' : p;
    file = path.normalize(path.join(PUBLIC, file));
    if (!file.startsWith(PUBLIC)) return send(res, 403, { ok: false });
    if (!path.extname(file) && fs.existsSync(file + '.html')) file += '.html';
    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(PUBLIC, 'index.html');
    return sendStatic(req, res, file);
  } catch (e) {
    if (e instanceof Refusal) return send(res, e.status, { ok: false, reason: e.reason });
    console.error(e);
    return send(res, 500, { ok: false, reason: 'internal error' });
  }
});
// Self-update: when the server runs from a git checkout, it checks for new commits every few minutes and pulls
// them. Before switching, it test-boots the new version on a spare port against a copy of the city: every file
// must parse and the copy must answer /healthz. Only then does it save the city and exit so the process manager
// starts the new version. A version that fails is rolled back and skipped until a newer commit arrives, so a bad
// commit can't take the site down. AUTO_UPDATE=0 turns this off.
const REPO_ROOT = path.resolve(ROOT, '..');
const gitDir = [ROOT, REPO_ROOT].find((d) => fs.existsSync(path.join(d, '.git')));
const git = (args) => new Promise((resolve) => execFile('git', ['-C', gitDir, ...args], { timeout: 60_000 }, (err, out) => resolve(err ? null : String(out).trim())));
const nodeOk = (file) => new Promise((resolve) => execFile(process.execPath, ['--check', file], { timeout: 30_000 }, (err, _o, se) => resolve(err ? String(se || err.message).slice(0, 400) : null)));
async function preflight() {
  const src = path.join(ROOT, 'src');
  for (const f of fs.readdirSync(src).filter((x) => x.endsWith('.js'))) {
    const bad = await nodeOk(path.join(src, f));
    if (bad) return `${f} doesn't parse: ${bad}`;
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sunfall-preflight-'));
  const port = 18000 + Math.floor(Math.random() * 1000);
  let child = null, err = '';
  try {
    save();
    for (const f of fs.readdirSync(CFG.DATA_DIR)) { const s = path.join(CFG.DATA_DIR, f); if (fs.statSync(s).isFile()) fs.copyFileSync(s, path.join(tmp, f)); }
    child = spawn(process.execPath, [path.join(src, 'server.js')], { cwd: ROOT, stdio: ['ignore', 'ignore', 'pipe'],
      env: { ...process.env, PORT: String(port), DATA_DIR: tmp, AUTO_UPDATE: '0', FEE_SCAN: 'off', REAL_FOOTBALL: '0', PREFLIGHT: '1' } });
    child.stderr.on('data', (d) => { err = (err + d).slice(-600); });
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 500));
      if (child.exitCode !== null) return `the new version exited on boot: ${err.trim().slice(-400)}`;
      try { const r = await fetch(`http://127.0.0.1:${port}/healthz`); if (r.ok) return null; } catch {}
    }
    return 'the new version did not answer /healthz within 30 seconds';
  } catch (e) {
    return `preflight could not run: ${e.message}`;
  } finally {
    if (child && child.exitCode === null) child.kill('SIGKILL');
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
if (gitDir && process.env.AUTO_UPDATE !== '0') {
  const every = Math.max(0.1, Number(process.env.AUTO_UPDATE_MIN) || 5) * 60_000;
  let skip = null, busy = false;   // skip: an upstream commit that failed its test boot
  setInterval(async () => {
    if (busy) return; busy = true;
    try {
      if (await git(['fetch', '--quiet']) === null) return;
      const [here, there] = await Promise.all([git(['rev-parse', 'HEAD']), git(['rev-parse', '@{u}'])]);
      if (!here || !there || here === there || there === skip) return;
      if (await git(['pull', '--ff-only', '--quiet']) === null) { console.error('auto-update: pull failed'); return; }
      const bad = await preflight();
      if (bad) {
        console.error(`auto-update: ${there.slice(0, 7)} failed its test boot, staying on ${here.slice(0, 7)}: ${bad}`);
        await git(['reset', '--hard', here]);
        skip = there;
        return;
      }
      console.log(`auto-update: ${here.slice(0, 7)} -> ${there.slice(0, 7)} passed its test boot, restarting`);
      try { save(); } finally { process.exit(0); }
    } finally { busy = false; }
  }, every);
  console.log(`auto-update on: checking ${gitDir} every ${every / 60000} min`);
}

server.listen(PORT, () => console.log(`Sunfall on http://localhost:${PORT}  (MCP: /mcp, day = ${CFG.DAY_MS / 60000} min)`));
