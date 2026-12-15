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
  assert.deepEqual(await (await req('/status')).json(), { queues: [] });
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
