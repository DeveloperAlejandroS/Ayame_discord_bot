'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { History } = require('../src/history');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ayame-hist-'));
const track = n => ({ title: `T${n}`, url: `https://x/${n}`, duration: '1:00', durationSec: 60, thumbnail: null, requester: 'ana' });

test('la más reciente primero, con límite', () => {
  const h = new History({ dataDir: tmp() });
  for (let i = 1; i <= 5; i++) h.add({ guildId: '1', guildName: 'S', track: track(i), playedAt: new Date(2026, 0, i) });
  assert.deepEqual(h.list(3).map(i => i.title), ['T5', 'T4', 'T3']);
  assert.equal(h.list(30).length, 5);
  assert.equal(h.list(0).length, 0);
  const item = h.list(1)[0];
  assert.deepEqual(Object.keys(item).sort(), ['duration', 'durationSec', 'guildId', 'guildName', 'playedAt', 'requester', 'thumbnail', 'title', 'url']);
  assert.equal(item.playedAt, new Date(2026, 0, 5).toISOString());
});

test('guarda solo las últimas 100 y sobrevive a un reinicio', () => {
  const dir = tmp();
  const h = new History({ dataDir: dir });
  for (let i = 1; i <= 120; i++) h.add({ guildId: '1', track: track(i) });
  assert.equal(h.items.length, 100);
  h.flush();
  const again = new History({ dataDir: dir });
  assert.equal(again.items.length, 100);
  assert.equal(again.list(1)[0].title, 'T120');
  assert.equal(again.list(100).at(-1).title, 'T21');
});

test('ignora pistas sin URL', () => {
  const h = new History({ dataDir: tmp() });
  assert.equal(h.add({ guildId: '1', track: { title: 'x' } }), null);
  assert.equal(h.items.length, 0);
});
