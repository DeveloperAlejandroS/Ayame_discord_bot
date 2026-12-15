'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ayame-f3-'));
process.env.DATA_DIR = tmp();
const log = console.log; console.log = () => {};
const MusicQueue = require('../src/MusicQueue');
const { FILTERS, getFilter } = require('../src/filters');
const { cleanTitle, findLyrics, splitLyrics } = require('../src/lyrics');
const { QueueStore, MAX_AGE_MS } = require('../src/queueStore');
const { Playlists, PlaylistError, MAX_PLAYLISTS } = require('../src/playlists');
const { videoId } = require('../src/resolver');
const slash = require('../src/slash');
console.log = log;

const track = n => ({ title: `T${n}`, url: `https://www.youtube.com/watch?v=id${n}`, duration: '3:00', durationSec: 180, thumbnail: 'x', requester: 'a', requesterId: '1' });

test('filtros: ffmpeg recibe el -af y los nombres raros no valen', () => {
  const args = MusicQueue.ffmpegArgs({ filter: 'nightcore', seekSec: 10, normalize: false });
  assert.equal(args[args.indexOf('-af') + 1], FILTERS.nightcore.af);
  assert.ok(args.indexOf('-ss') < args.indexOf('-i'));
  assert.equal(MusicQueue.ffmpegArgs({ filter: 'toString', normalize: false }).includes('-af'), false);
  assert.equal(getFilter('__proto__'), null);
});

test('setFilter sin canción no reabre nada', () => {
  const q = new MusicQueue({ guildId: '1', send: async () => {} });
  assert.equal(q.setFilter('bassboost'), 'bassboost');
  assert.equal(q.setFilter('nope'), null);
});

test('persistState guarda lo necesario para retomar', () => {
  const q = new MusicQueue({ guildId: '42', id: '7', send: async () => {} });
  q.tracks = [track(2), track(3)];
  q.volume = 80; q.looping = true; q.filter = '8d';
  const s = q.persistState();
  assert.equal(s.guildId, '42');
  assert.equal(s.textChannelId, '7');
  assert.equal(s.tracks.length, 2);
  assert.equal(s.volume, 80);
  assert.equal(s.filter, '8d');
  assert.equal(s.current, null);
  assert.ok(Date.parse(s.savedAt));
});

test('letras: limpia títulos de YouTube', () => {
  assert.equal(cleanTitle('Avenged Sevenfold - Dear God (Official Music Video)'), 'Avenged Sevenfold - Dear God');
  assert.equal(cleanTitle('Artist - Song [HD] ft. Otro'), 'Artist - Song');
  assert.equal(cleanTitle('Canción | Canal Oficial'), 'Canción');
  assert.equal(cleanTitle('Minecraft - "Minero" (Parodia de "Torero")'), 'Minecraft - Minero (Parodia de Torero)');
});

test('letras: usa el primer resultado con letra', async () => {
  let url;
  const fake = async (u) => { url = u; return { ok: true, json: async () => [
    { trackName: 'Inst', artistName: 'X', instrumental: true, plainLyrics: '' },
    { trackName: 'Dear God', artistName: 'A7X', plainLyrics: 'line1\nline2\n', syncedLyrics: '[00:01]x' },
  ] }; };
  const r = await findLyrics('Dear God (Official Video)', fake);
  assert.deepEqual(r, { title: 'Dear God', artist: 'A7X', lyrics: 'line1\nline2', synced: true });
  assert.match(url, /lrclib\.net\/api\/search\?q=Dear%20God$/);
  assert.equal(await findLyrics('x', async () => ({ ok: true, json: async () => [] })), null);
  await assert.rejects(findLyrics('x', async () => ({ ok: false, status: 503 })), /503/);
});

test('letras: se parten por líneas', () => {
  const text = Array.from({ length: 100 }, (_, i) => `línea ${i} `.repeat(10)).join('\n');
  const parts = splitLyrics(text, 1000);
  assert.ok(parts.every(p => p.length <= 1000));
  assert.equal(parts.join('\n'), text);
});

test('cola guardada: guardar, cargar, caducar y borrar', () => {
  const store = new QueueStore(tmp());
  store.save({ guildId: '1', current: track(1), tracks: [], savedAt: new Date().toISOString() });
  assert.equal(store.load('1').current.title, 'T1');
  assert.deepEqual(store.list(), ['1']);
  assert.equal(store.load('1', Date.now() + MAX_AGE_MS + 1000), null);
  store.save({ guildId: '1', current: null, tracks: [], savedAt: new Date().toISOString() }); // vacía = borrar
  assert.equal(store.load('1'), null);
  assert.throws(() => store.save({ guildId: '../x', current: track(1), tracks: [] }), /guildId/);
});

test('playlists por usuario', () => {
  const p = new Playlists(tmp());
  assert.deepEqual(p.list('u'), []);
  assert.equal(p.save('u', 'Rock', [track(1), track(2)]).count, 2);
  assert.equal(p.add('u', 'rock', [track(3)]).count, 3);     // sin distinguir mayúsculas
  assert.equal(p.get('u', 'ROCK').name, 'Rock');
  assert.equal(p.removeTrack('u', 'Rock', 2).title, 'T2');
  assert.equal(p.removeTrack('u', 'Rock', 9), null);
  assert.deepEqual(p.list('u'), [{ name: 'Rock', count: 2 }]);
  assert.deepEqual(p.list('otro'), []);
  assert.equal(p.get('u', 'Rock').tracks[0].requester, undefined); // no guarda quién la pidió
  assert.throws(() => p.save('u', 'a/b', []), PlaylistError);
  assert.equal(p.delete('u', 'rock'), true);
  assert.equal(p.delete('u', 'rock'), false);
});

test('playlists: límite por persona', () => {
  const p = new Playlists(tmp());
  for (let i = 0; i < MAX_PLAYLISTS; i++) p.save('u', `p${i}`, [track(i)]);
  assert.throws(() => p.save('u', 'una más', []), PlaylistError);
  assert.equal(p.save('u', 'p0', [track(9)]).count, 1); // reemplazar sí se puede
});

test('autocompletado de playlists', () => {
  const lists = [{ name: 'Rock', count: 3 }, { name: 'Lofi', count: 10 }];
  assert.deepEqual(slash.playlistChoices(lists, 'lo'), [{ name: 'Lofi (10)', value: 'Lofi' }]);
  assert.equal(slash.playlistChoices(lists, '').length, 2);
});

test('videoId', () => {
  assert.equal(videoId('https://www.youtube.com/watch?v=abc&list=x'), 'abc');
  assert.equal(videoId('https://youtu.be/xyz'), 'xyz');
  assert.equal(videoId('no url'), null);
});
