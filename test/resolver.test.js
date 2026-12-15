'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

// resolver.js carga ytdlp.js, que anuncia qué yt-dlp usa: se silencia.
const log = console.log; console.log = () => {};
const r = require('../src/resolver');
console.log = log;

test('formatDuration', () => {
  assert.equal(r.formatDuration(0), '0:00');
  assert.equal(r.formatDuration(NaN), '0:00');
  assert.equal(r.formatDuration(65), '1:05');
  assert.equal(r.formatDuration(3725), '62:05');
});

test('lineToTrack', () => {
  const t = r.lineToTrack('abc123\tCanción 日本\t200\tNA');
  assert.deepEqual(t, {
    title: 'Canción 日本',
    url: 'https://www.youtube.com/watch?v=abc123',
    duration: '3:20',
    durationSec: 200,
    thumbnail: 'https://i.ytimg.com/vi/abc123/hqdefault.jpg',
  });
  assert.equal(r.lineToTrack('NA\tx\t1\tNA'), null);
  assert.equal(r.lineToTrack('id\tNA\tNA\thttps://img/x.jpg').title, 'Unknown');
  assert.equal(r.lineToTrack('id\tt\t1\thttps://img/x.jpg').thumbnail, 'https://img/x.jpg');
});

test('isVideoTrack descarta canales y playlists de la búsqueda', () => {
  // Caso real: buscar "nakiri ayame" devolvió primero el canal
  const canal = r.lineToTrack('UC7fk0CB07ly8oSl0aqKkqFg\tNakiri Ayame Ch. 百鬼あやめ\tNA\tNA');
  const lista = r.lineToTrack('PLabcdefghijklmnopqrstuvwxyz012345\tMix\tNA\tNA');
  const video = r.lineToTrack('z1W4c7ym49Y\tグッバイ宣言\t172\tNA');
  assert.equal(r.isVideoTrack(canal), false);
  assert.equal(r.isVideoTrack(lista), false);
  assert.equal(r.isVideoTrack(video), true);
  assert.equal(r.isVideoTrack(null), false);
});

test('detecta playlists y radios', () => {
  const pl = 'https://www.youtube.com/playlist?list=PLabc';
  const mix = 'https://www.youtube.com/watch?v=x&list=RDx&start_radio=1';
  assert.equal(r.isPlaylistUrl(pl), true);
  assert.equal(r.isPlaylistUrl(mix), false);
  assert.equal(r.isRadioUrl(mix), true);
  assert.equal(r.isPlaylistUrl('lofi beats'), false);
  assert.equal(r.cleanRadioUrl(mix), 'https://www.youtube.com/watch?v=x');
});

test('extractShuffleFlag', () => {
  assert.deepEqual(r.extractShuffleFlag(['url', 'SHUFFLE']), { query: 'url', shouldShuffle: true });
  assert.deepEqual(r.extractShuffleFlag(['a', 'b']), { query: 'a b', shouldShuffle: false });
});

test('shuffle conserva los elementos', () => {
  const a = [1, 2, 3, 4, 5, 6];
  assert.deepEqual([...r.shuffle([...a])].sort(), a);
});

test('SoundCloud: canciones y sets', () => {
  assert.equal(r.isSoundCloudUrl('https://soundcloud.com/forss/flickermood'), true);
  assert.equal(r.isSoundCloudUrl('soundcloud.com/forss/flickermood'), true);
  assert.equal(r.isSoundCloudUrl('https://on.soundcloud.com/AbCd'), true);
  assert.equal(r.isSoundCloudUrl('https://api-v2.soundcloud.com/tracks/295'), true);
  assert.equal(r.isSoundCloudUrl('https://soundcloud.com.evil.com/x'), false);
  assert.equal(r.isSoundCloudUrl('lofi soundcloud.com'), false);
  assert.equal(r.isSoundCloudSet('https://soundcloud.com/forss/sets/soulhack'), true);
  assert.equal(r.isSoundCloudSet('https://soundcloud.com/forss/flickermood'), false);
  // Un enlace de SoundCloud no se confunde con una playlist de YouTube.
  assert.equal(r.isPlaylistUrl('https://soundcloud.com/forss/sets/soulhack'), false);
});

test('directLineToTrack usa la URL de la página y no inventa miniaturas de YouTube', () => {
  const t = r.directLineToTrack('293\tFlickermood\t213.9\tNA\thttps://soundcloud.com/forss/flickermood', 'https://on.soundcloud.com/x');
  assert.deepEqual(t, { title: 'Flickermood', url: 'https://soundcloud.com/forss/flickermood', duration: '3:33', durationSec: 213, thumbnail: null });
  assert.equal(r.directLineToTrack('9\tX\tNA\thttps://i/x.jpg\tNA', 'https://soundcloud.com/a/b').url, 'https://soundcloud.com/a/b');
  // isVideoTrack es solo para búsquedas de YouTube: una pista de SoundCloud no pasaría.
  assert.equal(r.isVideoTrack(t), false);
});

test('resolveListLazy: la primera enseguida, el resto en orden y por lotes', async () => {
  const resolve = async q => {
    if (q === 'mala') throw new Error('no existe');
    return { title: q, url: `https://x/${q}` };
  };
  const batches = [];
  const done = new Promise(res => {
    const items = ['mala', 'a', 'b', 'mala', 'c', 'd', 'e'];
    r.resolveListLazy(items, false, batch => { batches.push(batch.map(t => t.title)); if (batches.flat().length >= 4) res(); }, { title: 'L', resolve, concurrency: 2 })
      .then(out => {
        assert.equal(out.firstTrack.title, 'a');
        assert.equal(out.totalEstimate, 7);
      });
  });
  const warn = console.warn; console.warn = () => {};
  const log2 = console.log; console.log = () => {};
  try { await done; } finally { console.warn = warn; console.log = log2; }
  assert.deepEqual(batches.flat(), ['b', 'c', 'd', 'e']);
});

test('resolveListLazy: deja de resolver si la cola ya no existe', async () => {
  let resolved = 0;
  const resolve = async q => { resolved++; return { title: q, url: q }; };
  const log2 = console.log; console.log = () => {};
  try {
    await r.resolveListLazy(['1', '2', '3', '4', '5', '6'], false, () => false, { resolve, concurrency: 2 });
    await new Promise(res => setTimeout(res, 50));
  } finally { console.log = log2; }
  assert.equal(resolved, 3); // la primera + un lote
});
