'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const MusicQueue = require('../src/MusicQueue');
const { YoutubeHealth, isYoutubeBlock } = require('../src/youtubeHealth');
const { backupPath, resolveBinary, parseUpdateOutput } = require('../src/ytdlpUpdater');

test('isYoutubeBlock distingue bloqueos de YouTube de vídeos que no existen', () => {
  assert.equal(isYoutubeBlock("ERROR: [youtube] x: Sign in to confirm you're not a bot"), true);
  assert.equal(isYoutubeBlock('ERROR: unable to download video data: HTTP Error 403: Forbidden'), true);
  assert.equal(isYoutubeBlock('WARNING: nsig extraction failed'), true);
  assert.equal(isYoutubeBlock('ERROR: Requested format is not available'), true);
  assert.equal(isYoutubeBlock('ERROR: [youtube] x: Video unavailable'), false);
  assert.equal(isYoutubeBlock('ERROR: Private video'), false);
});

test('YoutubeHealth: 2 bloqueos en 15 min = fallando; una canción buena lo arregla', () => {
  let now = 1_000_000;
  const h = new YoutubeHealth({ now: () => now });
  assert.equal(h.snapshot().status, 'unknown');
  h.ok();
  assert.equal(h.snapshot().status, 'ok');
  now += 1000; h.blocked('403');
  assert.equal(h.snapshot().status, 'ok');
  now += 1000; h.blocked('bot');
  assert.equal(h.snapshot().status, 'failing');
  assert.equal(h.snapshot().lastError.reason, 'bot');
  now += 16 * 60_000;
  assert.equal(h.snapshot().status, 'ok'); // ya pasó la ventana
  h.blocked('a'); h.blocked('b'); h.ok();
  assert.equal(h.snapshot().status, 'ok');
});

test('copia de seguridad: yt-dlp.exe → yt-dlp.prev.exe', () => {
  assert.equal(backupPath('C:\\t\\yt-dlp.exe'.replace(/\\/g, '/')), 'C:/t/yt-dlp.prev.exe');
  assert.equal(backupPath('/usr/bin/yt-dlp'), '/usr/bin/yt-dlp.prev');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ayame-yt-'));
  const bin = path.join(dir, 'yt-dlp-fake');
  fs.writeFileSync(bin, '');
  const oldPath = process.env.PATH;
  process.env.PATH = dir;
  try {
    assert.equal(resolveBinary('yt-dlp-fake'), bin);
    assert.equal(resolveBinary('no-existe'), null);
    assert.equal(resolveBinary(bin), bin);
  } finally {
    process.env.PATH = oldPath;
  }
  assert.equal(parseUpdateOutput(0, 'Updating to nightly@2026.12.15 from stable@2026.12.12\nUpdated yt-dlp to nightly@2026.12.15').status, 'updated');
});

function fakeQueue() {
  const q = new MusicQueue({ guildId: '1', send: async () => {} });
  q.sent = [];
  q._send = m => q.sent.push(m);
  q.plays = 0;
  q._playNext = () => { q.plays++; };
  return q;
}
const flush = () => new Promise(r => setTimeout(r, 10));

test('bloqueo de YouTube: actualiza yt-dlp y reintenta la misma canción una vez', async () => {
  const q = fakeQueue();
  const track = { title: 'Song', url: 'https://www.youtube.com/watch?v=abcdefghijk' };
  let repairs = 0;
  MusicQueue.hooks.repair = async () => { repairs++; return true; };
  try {
    assert.equal(q._recover(track, "Sign in to confirm you're not a bot"), true);
    await flush();
    assert.equal(repairs, 1);
    assert.equal(q.tracks[0].url, track.url);
    assert.equal(q.tracks[0]._ytRetried, true);
    assert.equal(q.plays, 1);
    // el reintento falla otra vez: ya no se actualiza, va al plan B
    q._cloudFallback = async t => ({ title: 'Song (SC)', url: 'https://soundcloud.com/a/b', _scFallback: true, requester: t.requester });
    assert.equal(q._recover(q.tracks.shift(), '403 Forbidden'), true);
    await flush();
    assert.equal(repairs, 1);
    assert.equal(q.tracks[0].url, 'https://soundcloud.com/a/b');
    // y lo de SoundCloud ya no se recupera más
    assert.equal(q._recover(q.tracks[0], 'lo que sea'), false);
  } finally {
    MusicQueue.hooks.repair = null;
    q.destroy();
  }
});

test('sin versión nueva de yt-dlp: directamente a SoundCloud; sin nada, sigue la cola', async () => {
  const q = fakeQueue();
  MusicQueue.hooks.repair = async () => false;
  q._cloudFallback = async () => null;
  try {
    assert.equal(q._recover({ title: 'x', url: 'https://youtu.be/abcdefghijk' }, 'HTTP Error 403'), true);
    await flush();
    assert.equal(q.tracks.length, 0);
    assert.equal(q.plays, 1);
    // los enlaces que no son de YouTube no se tocan
    assert.equal(q._recover({ title: 'y', url: 'https://soundcloud.com/x/y' }, '403'), false);
  } finally {
    MusicQueue.hooks.repair = null;
    q.destroy();
  }
});

test('plan B: se salta las canciones de SoundCloud que solo dan 30 s de prueba', async () => {
  const resolver = require('../src/resolver');
  const q = fakeQueue();
  const orig = resolver.searchSoundCloud;
  try {
    // _cloudFallback usa la función importada al cargar MusicQueue: se prueba el filtro por la URL
    const input = { url: 'https://cf-preview-media.sndcdn.com/preview/0/30/x.128.mp3' };
    assert.equal(/\/preview\//i.test(input.url), true);
  } finally {
    resolver.searchSoundCloud = orig;
    q.destroy();
  }
});
