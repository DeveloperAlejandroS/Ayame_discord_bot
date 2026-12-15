'use strict';

// Letras con LRCLIB (https://lrclib.net): gratis y sin clave.

const API = 'https://lrclib.net/api/search';
const { version } = require('../package.json');
const USER_AGENT = `AyameDiscordBot/${version} (+https://github.com/DeveloperAlejandroS/Ayame_discord_bot)`;

/**
 * Limpia un título de YouTube para buscar la letra:
 * quita "(Official Video)", "[Lyrics]", "ft. X", "| Canal", etc.
 */
function cleanTitle(title) {
  return String(title ?? '')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\((?:[^)]*\b(?:official|video|audio|lyrics?|letra|visualizer|mv|hd|4k|remaster(?:ed)?|live|en vivo)\b[^)]*)\)/gi, ' ')
    .replace(/\b(?:official\s+(?:music\s+)?video|official\s+audio|lyric\s+video|video\s+oficial|audio\s+oficial)\b/gi, ' ')
    .replace(/\s(?:ft\.?|feat\.?|featuring)\s.+$/i, ' ')
    .replace(/\s[|｜].*$/, ' ')
    .replace(/["“”]/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/**
 * Busca la letra. Devuelve { title, artist, lyrics, synced } o null.
 * @param {string} query
 * @param {typeof fetch} [fetchFn]
 */
async function findLyrics(query, fetchFn = fetch) {
  const q = cleanTitle(query);
  if (!q) return null;
  const res = await fetchFn(`${API}?q=${encodeURIComponent(q)}`, {
    headers: { 'User-Agent': USER_AGENT },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`LRCLIB ${res.status}`);
  const results = await res.json();
  const hit = Array.isArray(results) ? results.find(r => r.plainLyrics && !r.instrumental) : null;
  if (!hit) return null;
  return { title: hit.trackName, artist: hit.artistName, lyrics: hit.plainLyrics.trim(), synced: !!hit.syncedLyrics };
}

/** Parte la letra en trozos de como mucho `max` caracteres, cortando por líneas. */
function splitLyrics(text, max = 4000) {
  const chunks = [];
  let current = '';
  for (const line of text.split('\n')) {
    const piece = line.length > max ? line.slice(0, max) : line;
    if (current.length + piece.length + 1 > max) { chunks.push(current); current = ''; }
    current += (current ? '\n' : '') + piece;
  }
  if (current) chunks.push(current);
  return chunks;
}

module.exports = { cleanTitle, findLyrics, splitLyrics };
