'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = path.join(os.tmpdir(), 'ayame-mq-test');
const log = console.log; console.log = () => {};
const MusicQueue = require('../src/MusicQueue');
const bus = require('../src/bus');
console.log = log;

const t = n => ({ title: `T${n}`, url: `https://youtu.be/${n}` });

function queueWith(n) {
  const q = new MusicQueue({ guildId: 'g1', send: async () => {} });
  q.tracks = Array.from({ length: n }, (_, i) => t(i + 1));
  return q;
}

test('ffmpegArgs: seek antes de la entrada y volumen como filtro', () => {
  const base = MusicQueue.ffmpegArgs();
  assert.equal(base.includes('-ss'), false);
  assert.equal(base.includes('-af'), false);
  const a = MusicQueue.ffmpegArgs({ seekSec: 90, volume: 50 });
  assert.deepEqual(a.slice(0, 4), ['-ss', '90', '-i', 'pipe:0']);
  assert.equal(a[a.indexOf('-af') + 1], 'volume=0.50');
});

test('remove, move y clear', () => {
  console.log = () => {};
  try {
    const q = queueWith(4);
    assert.equal(q.remove(0), null);
    assert.equal(q.remove(5), null);
    assert.equal(q.remove(2).title, 'T2');
    assert.deepEqual(q.tracks.map(x => x.title), ['T1', 'T3', 'T4']);
    assert.equal(q.move(3, 1).title, 'T4');
    assert.deepEqual(q.tracks.map(x => x.title), ['T4', 'T1', 'T3']);
    assert.equal(q.move(1, 9), null);
    assert.equal(q.clear(), 3);
    assert.equal(q.tracks.length, 0);
  } finally { console.log = log; }
});

test('los cambios de cola se publican en el bus con el servidor', () => {
  console.log = () => {};
  try {
    const q = queueWith(2);
    const seen = [];
    const fn = d => seen.push(d);
    bus.on('queue', fn);
    q.remove(1);
    bus.off('queue', fn);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].guildId, 'g1');
    assert.equal(seen[0].total, 1);
  } finally { console.log = log; }
});

test('setVolume limita a 0-200 sin canción sonando', () => {
  const q = queueWith(0);
  assert.equal(q.setVolume(500), 200);
  assert.equal(q.setVolume(-3), 0);
  assert.equal(q.restartAt(10), false); // nada sonando
  assert.equal(q.positionSec, 0);
});
