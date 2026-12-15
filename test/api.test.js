'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { createApi, startApi } = require('../src/api');

function setup(t, adapterOverrides = {}) {
  const bus = new EventEmitter();
  const calls = [];
  const adapter = {
    health: () => ({ ok: true }),
    status: () => ({ queues: [] }),
    play: async (q, g) => { calls.push(['play', q, g]); return { ok: true }; },
    control: (a, g) => { calls.push(['control', a, g]); return { ok: true }; },
    ...adapterOverrides,
  };
  return { bus, calls, adapter };
}

async function start(t, overrides) {
  const ctx = setup(t, overrides);
  const api = createApi({ port: 0, bus: ctx.bus, adapter: ctx.adapter, token: 'secreto' });
  await api.listen();
  t.after(() => api.close());
  const base = `http://127.0.0.1:${api.port}`;
  const req = (p, opts = {}) => fetch(base + p, {
    ...opts,
    headers: { Authorization: 'Bearer secreto', 'Content-Type': 'application/json', ...(opts.headers ?? {}) },
  });
  return { ...ctx, api, base, req };
}

test('sin token → 401', async (t) => {
  const { base } = await start(t);
  const res = await fetch(`${base}/health`);
  assert.equal(res.status, 401);
  const bad = await fetch(`${base}/health`, { headers: { Authorization: 'Bearer otro' } });
  assert.equal(bad.status, 401);
});

test('host distinto (DNS rebinding) → 403', async (t) => {
  const { api } = await start(t);
  const http = require('http');
  const status = await new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: api.port, path: '/health', headers: { Host: 'evil.example:80', Authorization: 'Bearer secreto' } },
      res => { res.resume(); resolve(res.statusCode); }).on('error', reject);
  });
  assert.equal(status, 403);
});

test('health y status', async (t) => {
  const { req } = await start(t);
  assert.deepEqual(await (await req('/health')).json(), { ok: true });
  assert.deepEqual((await (await req('/status')).json()).queues, []);
});

test('play valida y llama al bot', async (t) => {
  const { req, calls } = await start(t);
  assert.equal((await req('/play', { method: 'POST', body: '{}' })).status, 400);
  assert.equal((await req('/play', { method: 'POST', body: 'no json' })).status, 400);
  const res = await req('/play', { method: 'POST', body: JSON.stringify({ query: ' lofi ', guildId: '9' }) });
  assert.equal(res.status, 200);
  assert.deepEqual(calls, [['play', 'lofi', '9']]);
});

test('play que falla → 409 con el motivo', async (t) => {
  const { req } = await start(t, { play: async () => ({ ok: false, error: 'sin canal' }) });
  const res = await req('/play', { method: 'POST', body: JSON.stringify({ query: 'x' }) });
  assert.equal(res.status, 409);
  assert.equal((await res.json()).error, 'sin canal');
});

test('control solo acepta acciones conocidas', async (t) => {
  const { req, calls } = await start(t);
  assert.equal((await req('/control', { method: 'POST', body: JSON.stringify({ action: 'rm -rf' }) })).status, 400);
  assert.equal((await req('/control', { method: 'POST', body: JSON.stringify({ action: 'skip' }) })).status, 200);
  assert.deepEqual(calls, [['control', 'skip', undefined]]);
});

test('ruta desconocida → 404 y error interno → 500 sin detalles', async (t) => {
  t.mock.method(console, 'error', () => {});
  const { req } = await start(t, { status: () => { throw new Error('secreto interno'); } });
  assert.equal((await req('/nada')).status, 404);
  const res = await req('/status');
  assert.equal(res.status, 500);
  assert.equal((await res.json()).error, 'error interno');
});

test('events reenvía el bus por SSE (token en la URL)', async (t) => {
  const { base, bus } = await start(t);
  const ctrl = new AbortController();
  t.after(() => ctrl.abort());
  const res = await fetch(`${base}/events?token=secreto`, { signal: ctrl.signal });
  assert.equal(res.headers.get('content-type'), 'text/event-stream; charset=utf-8');
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let text = '';
  text += dec.decode((await reader.read()).value);
  assert.match(text, /event: hello/);
  bus.emit('track', { guildId: '1', title: 'Canción' });
  while (!text.includes('event: track')) text += dec.decode((await reader.read()).value);
  assert.match(text, /event: track\ndata: {"guildId":"1","title":"Canción"}/);
});

test('startApi: puerto ocupado → usa otro con el mismo token', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const { bus, adapter } = setup(t);
  const first = await startApi({ port: 0, bus, adapter, token: 'a' });
  t.after(() => first.close());
  const second = await startApi({ port: first.port, bus, adapter, token: 'a' });
  t.after(() => second.close());
  assert.notEqual(second.port, first.port);
  assert.equal(second.token, 'a');
  assert.equal(bus.listenerCount('track'), 2); // el intento fallido no deja oyentes
});

test('writeInfoFile guarda puerto y token', async (t) => {
  const { api } = await start(t);
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ayame-api-')), 'info.json');
  api.writeInfoFile(file);
  const info = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(info.port, api.port);
  assert.equal(info.token, 'secreto');
});

// ── Rutas nuevas para el launcher ────────────────────────────────────────────

/** Promesa que se resuelve desde fuera, para simular tareas largas. */
function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}

test('status añade los filtros sin tocar el resto', async (t) => {
  const { req } = await start(t, { status: () => ({ ready: true, queues: [] }) });
  const body = await (await req('/status')).json();
  assert.equal(body.ready, true);
  assert.deepEqual(body.queues, []);
  assert.ok(Array.isArray(body.filters));
  assert.ok(body.filters.includes('nightcore'));
});

test('history: límite por defecto, máximo y validación', async (t) => {
  const limits = [];
  const { req, base } = await start(t, { history: n => { limits.push(n); return [{ title: 'a' }]; } });
  assert.deepEqual(await (await req('/history')).json(), { items: [{ title: 'a' }] });
  await req('/history?limit=500');
  await req('/history?limit=5');
  assert.deepEqual(limits, [30, 100, 5]);
  assert.equal((await req('/history?limit=abc')).status, 400);
  assert.equal((await fetch(`${base}/history`)).status, 401);
});

test('ytdlp/update devuelve el resultado y rechaza dos a la vez', async (t) => {
  const d = deferred();
  const { req } = await start(t, { updateYtdlp: () => d.promise });
  const first = req('/ytdlp/update', { method: 'POST' });
  await new Promise(r => setTimeout(r, 50));
  assert.equal((await req('/ytdlp/update', { method: 'POST' })).status, 409);
  d.resolve({ ok: true, version: '2026.12.12', message: 'al día' });
  const res = await first;
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, version: '2026.12.12', message: 'al día' });
  // Terminada la primera, se puede volver a lanzar.
  assert.equal((await req('/ytdlp/update', { method: 'POST' })).status, 200);
});

test('alerts y alerts/check (409 si ya hay una revisión)', async (t) => {
  const d = deferred();
  const overview = { everyHours: 3, lastCheck: null, nextCheck: null, free: [], deals: [], guilds: [] };
  const { req } = await start(t, { alerts: () => overview, checkAlerts: () => d.promise });
  assert.deepEqual(await (await req('/alerts')).json(), overview);
  const first = req('/alerts/check', { method: 'POST' });
  await new Promise(r => setTimeout(r, 50));
  assert.equal((await req('/alerts/check', { method: 'POST' })).status, 409);
  d.resolve({ ok: true, free: 2, deals: 5 });
  assert.deepEqual(await (await first).json(), { ok: true, free: 2, deals: 5 });
});

test('el adaptador puede responder 409 por su cuenta (revisión programada en marcha)', async (t) => {
  const busy = Object.assign(new Error('ya hay una revisión'), { status: 409 });
  const { req } = await start(t, { checkAlerts: async () => { throw busy; } });
  const res = await req('/alerts/check', { method: 'POST' });
  assert.equal(res.status, 409);
  assert.equal((await res.json()).error, 'ya hay una revisión');
});

test('alerts/config valida el cuerpo antes de llamar al bot', async (t) => {
  const calls = [];
  const { req } = await start(t, { alertsConfig: (g, p) => { calls.push([g, p]); return { guildId: g, ...p }; } });
  const post = body => req('/alerts/config', { method: 'POST', body: JSON.stringify(body) });
  for (const bad of [
    {}, [], { guildId: 'abc' }, { guildId: 123456789 }, { guildId: '1234' },
    { guildId: '123456789', enabled: 'yes' },
    { guildId: '123456789', channelId: 'general' },
    { guildId: '123456789', channelId: 42 },
    { guildId: '123456789', minDiscount: 101 },
    { guildId: '123456789', minDiscount: -1 },
    { guildId: '123456789', minDiscount: '50' },
  ]) {
    assert.equal((await post(bad)).status, 400, JSON.stringify(bad));
  }
  assert.equal(calls.length, 0);

  const res = await post({ guildId: '123456789', enabled: true, channelId: '987654321', minDiscount: 80, extra: 'x' });
  assert.equal(res.status, 200);
  assert.deepEqual(calls, [['123456789', { enabled: true, channelId: '987654321', minDiscount: 80 }]]);
  await post({ guildId: '123456789', channelId: null });
  assert.deepEqual(calls[1], ['123456789', { channelId: null }]);
});

test('alerts/config: servidor desconocido → 404 y cuerpo enorme → 413', async (t) => {
  const { req } = await start(t, { alertsConfig: () => { throw Object.assign(new Error('servidor desconocido'), { status: 404 }); } });
  const res = await req('/alerts/config', { method: 'POST', body: JSON.stringify({ guildId: '123456789' }) });
  assert.equal(res.status, 404);
  const big = await req('/alerts/config', { method: 'POST', body: JSON.stringify({ guildId: '123456789', x: 'a'.repeat(20_000) }) }).catch(() => null);
  if (big) assert.equal(big.status, 413); // el servidor puede cortar la conexión antes de responder
});

test('rutas nuevas sin token → 401', async (t) => {
  const { base } = await start(t);
  for (const [method, p] of [['POST', '/ytdlp/update'], ['GET', '/history'], ['GET', '/alerts'], ['POST', '/alerts/check'], ['POST', '/alerts/config']]) {
    assert.equal((await fetch(base + p, { method })).status, 401, p);
  }
});

test('guilds, settings y alerts/run', async (t) => {
  const seen = [];
  const { req } = await start(t, {
    guilds: () => [{ id: '123456', name: 'Cueva' }],
    updateSettings: (g, s) => { seen.push(['settings', g, s]); return { ok: true }; },
    runAlerts: (g) => { seen.push(['run', g]); return { ok: true, results: {} }; },
  });
  assert.deepEqual(await (await req('/guilds')).json(), [{ id: '123456', name: 'Cueva' }]);

  const bad = await req('/settings', { method: 'POST', body: JSON.stringify({ guildId: 'x', settings: {} }) });
  assert.equal(bad.status, 400);
  const ok = await req('/settings', { method: 'POST', body: JSON.stringify({ guildId: '123456', settings: { alertDeals: true } }) });
  assert.equal(ok.status, 200);

  const run = await req('/alerts/run', { method: 'POST', body: JSON.stringify({ guildId: '123456' }) });
  assert.equal(run.status, 200);
  assert.deepEqual(seen, [['settings', '123456', { alertDeals: true }], ['run', '123456']]);
});
