'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const log = console.log; console.log = () => {};
const {
  parseExpiry, parseResolveOutput, waitMsFor, isPermanentError, failureReason, cacheKey, StreamUrlCache,
} = require('../src/streamUrl');
const MusicQueue = require('../src/MusicQueue');
console.log = log;

const GV = (exp, extra = '') => `https://rr1---sn-abc.googlevideo.com/videoplayback?expire=${exp}&ei=x&itag=251${extra}`;

test('parseExpiry: lee expire= en segundos y lo pasa a ms', () => {
  assert.equal(parseExpiry(GV(1700000000)), 1700000000 * 1000);
  assert.equal(parseExpiry('https://manifest.googlevideo.com/api/manifest/hls_playlist/expire/1700000123/ei/abc/file/index.m3u8'), 1700000123 * 1000);
  assert.equal(parseExpiry('https://example.com/audio.mp3'), null);
  assert.equal(parseExpiry(GV('abc')), null);
  assert.equal(parseExpiry(GV(0)), null);
  assert.equal(parseExpiry('no es una url'), null);
  assert.equal(parseExpiry(undefined), null);
});

test('parseResolveOutput: URL y cabeceras, sin saltos de línea colados', () => {
  const r = parseResolveOutput([
    GV(1700000000),
    JSON.stringify({ 'User-Agent': 'Mozilla/5.0', Accept: '*/*', Malo: 'a\r\nX-Inyectada: 1', Num: 3 }),
    '',
  ]);
  assert.equal(r.url, GV(1700000000));
  assert.deepEqual(r.headers, { 'User-Agent': 'Mozilla/5.0', Accept: '*/*' });
  assert.deepEqual(parseResolveOutput([GV(1), '{roto']).headers, {});
  assert.throws(() => parseResolveOutput(['', 'NA']), /ninguna URL/);
});

test('failureReason: una frase corta en español', () => {
  assert.equal(failureReason('ERROR: [youtube] abcdefghijk: This video is unavailable'), 'el vídeo no está disponible');
  assert.equal(failureReason('ERROR: [youtube] x: Video unavailable. This content is not available'), 'el vídeo no está disponible');
  assert.equal(failureReason('ERROR: [youtube] x: Private video. Sign in'), 'el vídeo es privado');
  assert.equal(failureReason('ERROR: [youtube] x: Sign in to confirm your age'), 'tiene restricción de edad');
  assert.equal(failureReason('yt-dlp not found'), 'yt-dlp no está instalado');
  assert.equal(failureReason('ffmpeg no está instalado'), 'ffmpeg no está instalado');
  assert.equal(failureReason('Server returned 403 Forbidden (access denied)'), 'YouTube rechazó la descarga (403)');
  assert.equal(failureReason(''), 'terminó sin audio');
  assert.equal(failureReason('WARNING: algo\nERROR: [generic] xyz: Algo raro pasó\nmás ruido'), 'Algo raro pasó');
  assert.ok(failureReason('x'.repeat(500)).length <= 150);
});

test('isPermanentError: solo los fallos que no se arreglan reintentando', () => {
  assert.equal(isPermanentError('ERROR: [youtube] x: This video is unavailable'), true);
  assert.equal(isPermanentError('ERROR: [youtube] x: Private video'), true);
  assert.equal(isPermanentError('yt-dlp timeout'), false);
  assert.equal(isPermanentError('HTTP Error 403: Forbidden'), false);
  assert.equal(isPermanentError(undefined), false);
});

test('cacheKey: el mismo vídeo con distintas URLs comparte entrada', () => {
  const k = cacheKey('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
  assert.equal(k, 'yt:dQw4w9WgXcQ');
  assert.equal(cacheKey('https://youtu.be/dQw4w9WgXcQ'), k);
  assert.equal(cacheKey('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=30&list=PLx'), k);
  assert.equal(cacheKey('https://example.com/a.mp3'), 'https://example.com/a.mp3');
});

function fakeCache(opts = {}) {
  let now = 1_000_000_000_000;
  const calls = [];
  const cache = new StreamUrlCache({
    now: () => now,
    resolver: async url => {
      calls.push(url);
      if (opts.fail) throw new Error(opts.fail);
      return { url: GV(Math.floor(now / 1000) + 3600), headers: { 'User-Agent': 'UA' } };
    },
    ...opts,
  });
  return { cache, calls, tick: ms => { now += ms; } };
}

test('StreamUrlCache: guarda, reutiliza y renueva antes de caducar', async () => {
  const debug = console.debug; console.debug = () => {};
  try {
    const { cache, calls, tick } = fakeCache({ marginMs: 5 * 60_000 });
    const a = await cache.resolve('https://www.youtube.com/watch?v=aaaaaaaaaaa');
    assert.equal(a.headers['User-Agent'], 'UA');
    await cache.resolve('https://youtu.be/aaaaaaaaaaa');
    assert.equal(calls.length, 1); // misma pista, una sola llamada a yt-dlp

    tick(54 * 60_000); // quedan 6 min: aún vale
    assert.ok(cache.get('https://youtu.be/aaaaaaaaaaa'));
    tick(2 * 60_000);  // quedan 4 min (< margen): se renueva
    assert.equal(cache.get('https://youtu.be/aaaaaaaaaaa'), null);
    await cache.resolve('https://youtu.be/aaaaaaaaaaa');
    assert.equal(calls.length, 2);

    cache.invalidate('https://youtu.be/aaaaaaaaaaa');
    assert.equal(cache.get('https://youtu.be/aaaaaaaaaaa'), null);
  } finally { console.debug = debug; }
});

test('StreamUrlCache: peticiones simultáneas comparten un solo yt-dlp', async () => {
  const debug = console.debug; console.debug = () => {};
  try {
    const { cache, calls } = fakeCache();
    cache.prefetch('https://youtu.be/bbbbbbbbbbb');
    cache.prefetch('https://youtu.be/bbbbbbbbbbb');
    const [x, y] = await Promise.all([
      cache.resolve('https://youtu.be/bbbbbbbbbbb'),
      cache.resolve('https://www.youtube.com/watch?v=bbbbbbbbbbb'),
    ]);
    assert.equal(calls.length, 1);
    assert.equal(x.url, y.url);
  } finally { console.debug = debug; }
});

test('StreamUrlCache: URLs sin expire= usan el TTL y hay límite de entradas', async () => {
  let now = 0;
  const cache = new StreamUrlCache({ now: () => now, ttlMs: 60_000, marginMs: 10_000, max: 2, resolver: async u => ({ url: `${u}/audio` }) });
  await cache.resolve('https://example.com/1');
  now = 49_000;
  assert.ok(cache.get('https://example.com/1'));
  now = 51_000;
  assert.equal(cache.get('https://example.com/1'), null);

  await cache.resolve('https://example.com/2');
  await cache.resolve('https://example.com/3');
  await cache.resolve('https://example.com/4');
  assert.equal(cache.size, 2);
  assert.equal(cache.get('https://example.com/2'), null); // la más antigua sale
  assert.ok(cache.get('https://example.com/4'));
});

test('StreamUrlCache: recuerda un rato los vídeos que no existen', async () => {
  const debug = console.debug; console.debug = () => {};
  try {
    const { cache, calls, tick } = fakeCache({ fail: 'ERROR: [youtube] ccccccccccc: This video is unavailable', negativeTtlMs: 60_000 });
    await assert.rejects(cache.resolve('https://youtu.be/ccccccccccc'), /unavailable/);
    await assert.rejects(cache.resolve('https://youtu.be/ccccccccccc'), /unavailable/);
    cache.prefetch('https://youtu.be/ccccccccccc');
    assert.equal(calls.length, 1);
    tick(61_000);
    await assert.rejects(cache.resolve('https://youtu.be/ccccccccccc'));
    assert.equal(calls.length, 2);

    // Un fallo pasajero no se recuerda.
    const t = fakeCache({ fail: 'yt-dlp timeout' });
    await assert.rejects(t.cache.resolve('https://youtu.be/ddddddddddd'));
    await assert.rejects(t.cache.resolve('https://youtu.be/ddddddddddd'));
    assert.equal(t.calls.length, 2);
  } finally { console.debug = debug; }
});

test('ffmpegArgs: URL directa con reconexión, cabeceras y seek antes de -i', () => {
  const input = { url: GV(1700000000), headers: { 'User-Agent': 'UA', Accept: '*/*' } };
  const a = MusicQueue.ffmpegArgs({ seekSec: 42, input });
  const i = a.indexOf('-i');
  assert.equal(a[i + 1], input.url);
  assert.ok(a.indexOf('-ss') < i && a[a.indexOf('-ss') + 1] === '42');
  for (const opt of ['-reconnect', '-reconnect_streamed', '-reconnect_delay_max', '-headers', '-nostdin']) {
    assert.ok(a.indexOf(opt) !== -1 && a.indexOf(opt) < i, opt);
  }
  assert.equal(a[a.indexOf('-headers') + 1], 'User-Agent: UA\r\nAccept: */*\r\n');
  assert.equal(a.includes('pipe:0'), false);
  assert.equal(a[a.length - 1], 'pipe:1');

  // Por tubería no hay opciones de red.
  const p = MusicQueue.ffmpegArgs({ seekSec: 42 });
  assert.equal(p[p.indexOf('-i') + 1], 'pipe:0');
  assert.equal(p.includes('-reconnect'), false);
  assert.equal(p.includes('-headers'), false);
  // Sin cabeceras no se pasa -headers.
  assert.equal(MusicQueue.ffmpegArgs({ input: { url: GV(1) } }).includes('-headers'), false);
  assert.equal(MusicQueue.headerLines({ A: 'b', C: 'x\ny' }), 'A: b\r\n');
});

test('createTrackStream: vídeo no disponible → termina sin audio y sin lanzar procesos', async () => {
  const debug = console.debug; console.debug = () => {};
  try {
    const { cache, calls } = fakeCache({ fail: 'ERROR: [youtube] eeeeeeeeeee: This video is unavailable' });
    const s = MusicQueue.createTrackStream('https://youtu.be/eeeeeeeeeee', {}, { cache, direct: true });
    let bytes = 0;
    s.stream.on('data', c => { bytes += c.length; });
    await new Promise(r => s.stream.on('end', r));
    assert.equal(bytes, 0);
    assert.equal(calls.length, 1);
    assert.equal(failureReason(s.getError()), 'el vídeo no está disponible');
    s.kill(); // no rompe nada tras terminar
  } finally { console.debug = debug; }
});

test('friendlyError reconoce "This video is unavailable"', () => {
  assert.match(MusicQueue.friendlyError('ERROR: [youtube] x: This video is unavailable'), /unavailable/);
});

test('available_at: se lee de la salida y se espera hasta esa hora', () => {
  const r = parseResolveOutput([GV(1), '{"User-Agent":"x"}', '1797335808']);
  assert.equal(r.availableAt, 1797335808000);
  assert.equal(parseResolveOutput([GV(1), '{}', 'NA']).availableAt, null);
  assert.equal(waitMsFor({ availableAt: 10_000 }, 6_000), 4_000);
  assert.equal(waitMsFor({ availableAt: 10_000 }, 12_000), 0);
  assert.equal(waitMsFor({ availableAt: null }), 0);
  assert.equal(waitMsFor({ availableAt: 100_000 }, 0), 15_000); // con tope
  const c = new StreamUrlCache({ now: () => 0 });
  c.set('https://www.youtube.com/watch?v=abcdefghijk', { url: GV(9999999999), headers: {}, availableAt: 3000 });
  assert.equal(c.get('https://youtu.be/abcdefghijk').availableAt, 3000);
});
