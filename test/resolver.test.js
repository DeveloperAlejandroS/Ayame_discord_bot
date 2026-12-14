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
