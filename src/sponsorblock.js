'use strict';

// SponsorBlock (https://sponsor.ajay.app): base de datos pública y gratuita de
// trozos de vídeos de YouTube marcados por la comunidad. Para música interesa la
// categoría "music_offtopic": intros, diálogos y escenas sin música de los
// videoclips. Sin clave. Se guarda en caché por vídeo.

const { videoId } = require('./resolver');

const API = 'https://sponsor.ajay.app/api/skipSegments';
const CATEGORIES = ['music_offtopic'];
const TTL_MS = 6 * 60 * 60 * 1000;
const MAX_ENTRIES = 300;
const TIMEOUT_MS = 4000;
const USER_AGENT = 'AyameDiscordBot/2.8 (+https://github.com/developeralejandros/ayame_discord_bot)';

const cache = new Map(); // videoId → { at, promise }

/** [[inicio, fin], ...] en segundos, ordenados, solo los que se saltan. */
function parseSegments(data) {
  if (!Array.isArray(data)) return [];
  return data
    .filter(s => s && (s.actionType ?? 'skip') === 'skip' && Array.isArray(s.segment))
    .map(s => s.segment.map(Number))
    .filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b) && b - a >= 2)
    .sort((x, y) => x[0] - y[0]);
}

async function fetchSegments(id, fetchFn = fetch) {
  const url = `${API}?videoID=${encodeURIComponent(id)}&categories=${encodeURIComponent(JSON.stringify(CATEGORIES))}`;
  const res = await fetchFn(url, { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (res.status === 404) return []; // el vídeo no tiene trozos marcados
  if (!res.ok) throw new Error(`SponsorBlock HTTP ${res.status}`);
  return parseSegments(await res.json());
}

/**
 * Trozos que saltar de una pista. Vacío si no es de YouTube o si falla.
 * @param {string} url
 * @returns {Promise<Array<[number, number]>>}
 */
function segments(url, fetchFn = fetch) {
  const id = videoId(url);
  if (!id) return Promise.resolve([]);
  const hit = cache.get(id);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.promise;
  const promise = fetchSegments(id, fetchFn).catch(err => {
    console.debug('[SponsorBlock]', err.message);
    cache.delete(id);
    return [];
  });
  cache.set(id, { at: Date.now(), promise });
  if (cache.size > MAX_ENTRIES) cache.delete(cache.keys().next().value);
  return promise;
}

module.exports = { segments, parseSegments, _cache: cache };
