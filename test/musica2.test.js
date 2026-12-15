'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const MusicQueue = require('../src/MusicQueue');
const { parseDuration } = require('../src/timeutil');
const { parseSegments } = require('../src/sponsorblock');
const { playerButtons, loopModeOf } = require('../src/ui');
const { FILTERS } = require('../src/filters');

test('parseDuration entiende 30m, 1h30m, 45, 1:30 y rechaza basura', () => {
  assert.equal(parseDuration('30m'), 30 * 60_000);
  assert.equal(parseDuration('1h30m'), 90 * 60_000);
  assert.equal(parseDuration('45'), 45 * 60_000);
  assert.equal(parseDuration('1:30'), 90 * 60_000);
  assert.equal(parseDuration('90s'), 90_000);
  assert.equal(parseDuration('2d'), 2 * 86_400_000);
  assert.equal(parseDuration('abc'), null);
  assert.equal(parseDuration('10x'), null);
  assert.equal(parseDuration(''), null);
});

test('volumen igualado: loudnorm va después del filtro', () => {
  const args = MusicQueue.ffmpegArgs({ filter: 'bassboost', normalize: true });
  const af = args[args.indexOf('-af') + 1];
  assert.ok(af.startsWith(FILTERS.bassboost.af));
  assert.ok(af.endsWith('loudnorm=I=-16:TP=-1.5:LRA=11'));
  assert.equal(MusicQueue.ffmpegArgs({ normalize: true }).includes('-af'), true);
});

test('SponsorBlock: solo trozos "skip" de 2 s o más, ordenados', () => {
  const segs = parseSegments([
    { segment: [200, 230], actionType: 'skip' },
    { segment: [0, 15.5], actionType: 'skip' },
    { segment: [50, 51], actionType: 'skip' },
    { segment: [80, 90], actionType: 'mute' },
    { segment: ['x', 9] },
  ]);
  assert.deepEqual(segs, [[0, 15.5], [200, 230]]);
  assert.deepEqual(parseSegments(null), []);
});

test('botones: dos filas con ⏮ y 💾, y el modo de repetición', () => {
  const rows = playerButtons(false, 'queue').map(r => r.toJSON());
  const ids = rows.flatMap(r => r.components.map(c => c.custom_id));
  assert.deepEqual(ids, ['player_back', 'player_pause_resume', 'player_skip', 'player_stop', 'player_loop', 'player_grab']);
  assert.equal(rows[1].components[0].label, 'Loop: Queue');
  assert.equal(playerButtons(false, true).map(r => r.toJSON())[1].components[0].label, 'Loop: Song');
  assert.equal(loopModeOf({ looping: false, loopQueue: true }), 'queue');
  assert.equal(loopModeOf(null), 'off');
});

test('sleep: programa y cancela el temporizador', () => {
  const q = new MusicQueue({ guildId: '1', send: async () => {} });
  const at = q.setSleep(60_000);
  assert.ok(at > Date.now());
  assert.equal(q.sleepAt, at);
  q.setSleep(null);
  assert.equal(q.sleepAt, null);
  q.destroy();
});

test('back sin historial no hace nada', () => {
  const q = new MusicQueue({ guildId: '1', send: async () => {} });
  assert.equal(q.back(), null);
  q.destroy();
});

test('la cola recuperada conserva el repetir cola', () => {
  const q = new MusicQueue({ guildId: '1', send: async () => {} });
  q.loopQueue = true;
  assert.equal(q.persistState().loopQueue, true);
  q.destroy();
});
