'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseSpotifyUrl, isSpotifyUrl, createSpotify, SpotifyError, metaContent } = require('../src/spotify');

const ID = '4cOdK2wGLETKBW3PvgPWqT';

test('reconoce enlaces y URIs de Spotify', () => {
  assert.deepEqual(parseSpotifyUrl(`https://open.spotify.com/track/${ID}`), { type: 'track', id: ID });
  assert.deepEqual(parseSpotifyUrl(`https://open.spotify.com/intl-es/track/${ID}?si=abc`), { type: 'track', id: ID });
  assert.deepEqual(parseSpotifyUrl(`open.spotify.com/album/${ID}`), { type: 'album', id: ID });
  assert.deepEqual(parseSpotifyUrl(`spotify:playlist:${ID}`), { type: 'playlist', id: ID });
  assert.deepEqual(parseSpotifyUrl(`spotify:track:${ID}`), { type: 'track', id: ID });
  assert.equal(parseSpotifyUrl(`https://open.spotify.com/artist/${ID}`), null);
  assert.equal(parseSpotifyUrl('https://evil.com/open.spotify.com/track/' + ID), null);
  assert.equal(isSpotifyUrl('never gonna give you up'), false);
});

test('metaContent lee etiquetas <meta> y entidades', () => {
  const html = '<meta property="og:title" content="A"/><meta name="music:musician_description" content="Simon &amp; Garfunkel"/>';
  assert.equal(metaContent(html, 'music:musician_description'), 'Simon & Garfunkel');
  assert.equal(metaContent(html, 'nada'), null);
});

/** fetch falso: responde según la URL. */
function fakeFetch(routes) {
  const calls = [];
  const fn = async (url, opts) => {
    calls.push({ url, opts });
    for (const [match, body] of routes) {
      if (url.includes(match)) {
        const value = typeof body === 'function' ? body(url) : body;
        if (value?.status) return { ok: false, status: value.status, json: async () => ({}), text: async () => '' };
        return { ok: true, status: 200, json: async () => value, text: async () => String(value) };
      }
    }
    return { ok: false, status: 404, json: async () => ({}), text: async () => '' };
  };
  fn.calls = calls;
  return fn;
}

test('sin claves: canción por oEmbed + artista de la página', async () => {
  const fetchImpl = fakeFetch([
    ['/oembed?', { title: 'Never Gonna Give You Up' }],
    [`/track/${ID}`, '<meta name="music:musician_description" content="Rick Astley"/>'],
  ]);
  const sp = createSpotify({ fetchImpl });
  const t = await sp.resolve(`https://open.spotify.com/track/${ID}`);
  assert.equal(t.type, 'track');
  assert.equal(t.query, 'Rick Astley - Never Gonna Give You Up');
  assert.match(fetchImpl.calls[0].opts.headers['User-Agent'], /^AyameDiscordBot\//);
});

test('sin claves: álbumes y playlists piden las claves', async () => {
  const sp = createSpotify({ fetchImpl: fakeFetch([]) });
  await assert.rejects(sp.resolve(`https://open.spotify.com/album/${ID}`), e => e instanceof SpotifyError && /SPOTIFY_CLIENT_ID/.test(e.message));
  await assert.rejects(sp.resolve(`spotify:playlist:${ID}`), e => e instanceof SpotifyError && /SPOTIFY_CLIENT_SECRET/.test(e.message));
});

test('sin claves y sin oEmbed: error claro', async () => {
  const sp = createSpotify({ fetchImpl: fakeFetch([['/oembed?', { status: 500 }]]) });
  await assert.rejects(sp.resolve(`spotify:track:${ID}`), SpotifyError);
});

test('con claves: canción, álbum paginado y playlist (máx. 100, sin podcasts)', async () => {
  const tr = (n, artist = 'Art') => ({ name: `S${n}`, type: 'track', artists: [{ name: artist }, { name: 'Feat' }, { name: 'Otro' }] });
  const fetchImpl = fakeFetch([
    ['accounts.spotify.com/api/token', { access_token: 'tok', expires_in: 3600 }],
    [`/v1/tracks/${ID}`, tr(0, 'Rick Astley')],
    ['/v1/albums/x/tracks', { items: [tr(3)], next: null }], // la página 2 va antes: es más concreta
    ['/v1/albums/', { name: 'Disco', tracks: { items: [tr(1), tr(2)], next: 'https://api.spotify.com/v1/albums/x/tracks?offset=2' } }],
    ['/v1/playlists/', {
      name: 'Lista',
      tracks: { items: [{ track: tr(1) }, { track: null }, { track: { name: 'Pod', type: 'episode' } }, { track: { ...tr(2), is_local: true } },
        ...Array.from({ length: 120 }, (_, i) => ({ track: tr(10 + i) }))], next: 'https://api.spotify.com/v1/more' },
    }],
  ]);
  const sp = createSpotify({ clientId: 'id', clientSecret: 'secret', fetchImpl });
  assert.equal(sp.hasKeys, true);

  const t = await sp.resolve(`spotify:track:${ID}`);
  assert.equal(t.query, 'Rick Astley, Feat - S0');

  const album = await sp.resolve(`https://open.spotify.com/album/${ID}`);
  assert.deepEqual(album, { type: 'album', title: 'Disco', queries: ['Art, Feat - S1', 'Art, Feat - S2', 'Art, Feat - S3'] });

  const pl = await sp.resolve(`https://open.spotify.com/playlist/${ID}`);
  assert.equal(pl.title, 'Lista');
  assert.equal(pl.queries.length, 100);
  assert.equal(pl.queries[0], 'Art, Feat - S1');
  assert.ok(!pl.queries.some(q => /Pod|S2$/.test(q)));

  // El token se pide una sola vez y va en la cabecera.
  assert.equal(fetchImpl.calls.filter(c => c.url.includes('/api/token')).length, 1);
  const tokenCall = fetchImpl.calls.find(c => c.url.includes('/api/token'));
  assert.equal(tokenCall.opts.headers.Authorization, `Basic ${Buffer.from('id:secret').toString('base64')}`);
  assert.equal(fetchImpl.calls.find(c => c.url.includes('/v1/tracks/')).opts.headers.Authorization, 'Bearer tok');
});

test('con claves: 404 y claves malas dan mensajes claros', async () => {
  const bad = createSpotify({ clientId: 'id', clientSecret: 'x', fetchImpl: fakeFetch([['/api/token', { status: 400 }]]) });
  await assert.rejects(bad.resolve(`spotify:album:${ID}`), e => e instanceof SpotifyError && /no son válidas/.test(e.message));
  const missing = createSpotify({ clientId: 'id', clientSecret: 'x', fetchImpl: fakeFetch([['/api/token', { access_token: 't', expires_in: 3600 }]]) });
  await assert.rejects(missing.resolve(`spotify:playlist:${ID}`), e => e instanceof SpotifyError && /no encuentra/.test(e.message));
});
