'use strict';

// Enlaces de Spotify. Spotify no deja reproducir su audio, así que cada canción
// se convierte en una búsqueda de YouTube "artista - título".
//
// Sin claves: se usa el oEmbed público (solo da el título) y, si se puede, el
// artista de las etiquetas <meta> de la página. Solo canciones sueltas.
// Con SPOTIFY_CLIENT_ID + SPOTIFY_CLIENT_SECRET: Web API (client credentials),
// con artista + título exactos, y además álbumes y playlists (hasta 100).

const { version: VERSION } = require('../package.json');

const FETCH_TIMEOUT_MS = 10_000;
const LIST_CAP = 100;
const USER_AGENT = `AyameDiscordBot/${VERSION} (+https://github.com/DeveloperAlejandroS/Ayame_discord_bot)`;

const URL_RE = /^(?:https?:\/\/)?open\.spotify\.com\/(?:intl-[a-z]{2}(?:-[a-z]{2})?\/)?(?:embed\/)?(track|album|playlist)\/([A-Za-z0-9]{22})(?:[/?#].*)?$/i;
const URI_RE = /^spotify:(track|album|playlist):([A-Za-z0-9]{22})$/i;

/** Error con un mensaje pensado para el usuario (en español). */
class SpotifyError extends Error {}

/**
 * Reconoce un enlace o URI de Spotify.
 * @returns {{ type: 'track'|'album'|'playlist', id: string }|null}
 */
function parseSpotifyUrl(input) {
  const s = String(input ?? '').trim();
  const m = URL_RE.exec(s) ?? URI_RE.exec(s);
  return m ? { type: m[1].toLowerCase(), id: m[2] } : null;
}

const isSpotifyUrl = input => parseSpotifyUrl(input) !== null;

/** "Artista - Título" (o solo el título si no hay artista). */
function searchQuery(artist, title) {
  const t = String(title ?? '').trim();
  const a = String(artist ?? '').trim();
  return a ? `${a} - ${t}` : t;
}

/** Lee el contenido de una etiqueta <meta> de un HTML (sin dependencias). */
function metaContent(html, name) {
  const re = new RegExp(`<meta\\s+(?:name|property)="${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"\\s+content="([^"]*)"`, 'i');
  const m = re.exec(html);
  return m ? decodeEntities(m[1]) : null;
}

function decodeEntities(s) {
  return s
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, '\'')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

/**
 * @param {object} [o]
 * @param {string} [o.clientId]
 * @param {string} [o.clientSecret]
 * @param {typeof fetch} [o.fetchImpl] para los tests
 */
function createSpotify({ clientId = '', clientSecret = '', fetchImpl = (...a) => fetch(...a), now = () => Date.now() } = {}) {
  const hasKeys = !!(clientId && clientSecret);
  let cachedToken = null; // { value, expiresAt }

  async function request(url, opts = {}) {
    return fetchImpl(url, {
      ...opts,
      headers: { 'User-Agent': USER_AGENT, ...(opts.headers ?? {}) },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  }

  async function token() {
    if (cachedToken && cachedToken.expiresAt > now()) return cachedToken.value;
    const res = await request('https://accounts.spotify.com/api/token', {
      method: 'POST',
      headers: {
        Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: 'grant_type=client_credentials',
    });
    if (!res.ok) {
      console.error(`[Spotify] Token rechazado: ${res.status}`);
      throw new SpotifyError('Las claves de Spotify (SPOTIFY_CLIENT_ID / SPOTIFY_CLIENT_SECRET) no son válidas.');
    }
    const data = await res.json();
    cachedToken = { value: data.access_token, expiresAt: now() + Math.max(60, (data.expires_in ?? 3600) - 60) * 1000 };
    return cachedToken.value;
  }

  async function api(path) {
    const res = await request(`https://api.spotify.com/v1${path}`, { headers: { Authorization: `Bearer ${await token()}` } });
    if (res.status === 401) cachedToken = null;
    if (res.status === 404) {
      throw new SpotifyError('Spotify no encuentra ese enlace (¿es privado? Las playlists creadas por el propio Spotify no se pueden leer con la API).');
    }
    if (!res.ok) throw new SpotifyError(`Spotify respondió con un error (${res.status}); prueba otra vez en un rato.`);
    return res.json();
  }

  /** Canción sin claves: oEmbed para el título y la página para el artista. */
  async function trackWithoutKeys(id) {
    const pageUrl = `https://open.spotify.com/track/${id}`;
    let title = null;
    try {
      const res = await request(`https://open.spotify.com/oembed?url=${encodeURIComponent(pageUrl)}`);
      if (res.ok) title = (await res.json())?.title ?? null;
    } catch (err) {
      console.warn('[Spotify] oEmbed:', err.message);
    }
    if (!title) throw new SpotifyError('No pude leer ese enlace de Spotify; prueba a buscar la canción por su nombre.');

    // El artista no viene en el oEmbed; la página lo trae en una etiqueta <meta>.
    let artist = null;
    try {
      const res = await request(pageUrl);
      if (res.ok) artist = metaContent(await res.text(), 'music:musician_description');
    } catch {} // sin artista también sirve
    return { query: searchQuery(artist, title), title, artist };
  }

  const artistOf = t => (t?.artists ?? []).map(a => a?.name).filter(Boolean).slice(0, 2).join(', ');

  async function trackWithKeys(id) {
    const t = await api(`/tracks/${id}`);
    return { query: searchQuery(artistOf(t), t.name), title: t.name, artist: artistOf(t) || null };
  }

  /** Canciones de un álbum o playlist (hasta LIST_CAP), como búsquedas. */
  async function collection(type, id) {
    const data = await api(type === 'album' ? `/albums/${id}` : `/playlists/${id}`);
    const queries = [];
    // La API ha llamado a la lista "tracks" y, en versiones nuevas, "items".
    let page = data.tracks ?? data.items ?? null;
    while (page && queries.length < LIST_CAP) {
      for (const entry of page.items ?? []) {
        const t = type === 'album' ? entry : (entry?.track ?? entry?.item);
        if (!t?.name || t.is_local || (t.type && t.type !== 'track')) continue; // podcasts, archivos locales
        queries.push(searchQuery(artistOf(t), t.name));
        if (queries.length >= LIST_CAP) break;
      }
      if (!page.next || queries.length >= LIST_CAP) break;
      page = await api(page.next.replace('https://api.spotify.com/v1', ''));
    }
    if (!queries.length) throw new SpotifyError('Ese álbum o playlist de Spotify está vacío.');
    return { title: data.name ?? 'Spotify', queries };
  }

  /**
   * Convierte un enlace de Spotify en búsquedas de YouTube.
   * @returns {Promise<{ type: 'track', query: string, title: string }
   *                  | { type: 'album'|'playlist', title: string, queries: string[] }>}
   */
  async function resolve(input) {
    const link = parseSpotifyUrl(input);
    if (!link) throw new SpotifyError('Ese enlace de Spotify no es válido.');
    if (link.type === 'track') {
      const t = hasKeys ? await trackWithKeys(link.id) : await trackWithoutKeys(link.id);
      console.log(`[Spotify] Canción: ${t.query}`);
      return { type: 'track', ...t };
    }
    if (!hasKeys) {
      throw new SpotifyError('Para álbumes y playlists de Spotify hacen falta SPOTIFY_CLIENT_ID y SPOTIFY_CLIENT_SECRET en el .env del bot. Las canciones sueltas funcionan sin claves.');
    }
    const list = await collection(link.type, link.id);
    console.log(`[Spotify] ${link.type === 'album' ? 'Álbum' : 'Playlist'} "${list.title}": ${list.queries.length} canciones`);
    return { type: link.type, ...list };
  }

  return { hasKeys, resolve };
}

let shared = null;
/** Cliente con las claves de la configuración del proceso. */
function getSpotify() {
  if (!shared) {
    const { config } = require('./config');
    shared = createSpotify(config.spotify);
  }
  return shared;
}

module.exports = { parseSpotifyUrl, isSpotifyUrl, createSpotify, getSpotify, SpotifyError, searchQuery, metaContent, LIST_CAP };
