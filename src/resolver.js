'use strict';

const { spawn } = require('child_process');
const { YTDLP, YTDLP_BASE_ARGS, killYtdlp } = require('./ytdlp');

const YT_URL_REGEX   = /^(https?:\/\/)?((www|m|music)\.)?(youtube\.com|youtu\.be)\/.+/;
const PLAYLIST_REGEX = /[?&]list=([a-zA-Z0-9_-]+)/;

// SoundCloud: los enlaces van directos a yt-dlp, como los de YouTube.
// on.soundcloud.com son enlaces cortos de compartir (yt-dlp los sigue) y
// api-v2.soundcloud.com/tracks/N sale en los sets largos.
const SOUNDCLOUD_URL_REGEX = /^(https?:\/\/)?((www|m|on|api|api-v2)\.)?soundcloud\.com\/[^\s]+$/i;
const SOUNDCLOUD_SET_REGEX = /^(https?:\/\/)?((www|m)\.)?soundcloud\.com\/[^/\s]+\/sets\/[^\s]+$/i;

const isSoundCloudUrl = q => SOUNDCLOUD_URL_REGEX.test(String(q ?? '').trim());
const isSoundCloudSet = q => SOUNDCLOUD_SET_REGEX.test(String(q ?? '').trim());

// ── Helpers ───────────────────────────────────────────────────────────────────

function formatDuration(seconds) {
  if (!seconds || isNaN(seconds)) return '0:00';
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${s.toString().padStart(2, '0')}`;
}

function thumbFor(id, thumb) {
  if (thumb && thumb !== 'NA' && thumb.startsWith('http')) return thumb;
  return `https://i.ytimg.com/vi/${id}/hqdefault.jpg`;
}

/** Convierte una línea "id\ttitle\tduration\tthumbnail" de yt-dlp --print en un track. */
function lineToTrack(line) {
  const [id, title, dur, thumb] = line.split('\t');
  if (!id || id === 'NA') return null;
  return {
    title:     title && title !== 'NA' ? title : 'Unknown',
    url:       `https://www.youtube.com/watch?v=${id}`,
    duration:  formatDuration(parseFloat(dur) || 0),
    durationSec: Math.floor(parseFloat(dur) || 0), // 0 = desconocida o directo
    thumbnail: thumbFor(id, thumb),
  };
}

const PRINT_FMT = '%(id)s\t%(title)s\t%(duration)s\t%(thumbnail)s';

// Para enlaces que no son de YouTube (SoundCloud): la URL sale de webpage_url.
const DIRECT_FMT = PRINT_FMT + '\t%(webpage_url)s';

/** Como lineToTrack, pero para sitios que no son YouTube. */
function directLineToTrack(line, fallbackUrl) {
  const [id, title, dur, thumb, pageUrl] = line.split('\t');
  if (!id || id === 'NA') return null;
  const seconds = parseFloat(dur) || 0;
  return {
    title:     title && title !== 'NA' ? title : 'Unknown',
    url:       pageUrl && /^https?:\/\//.test(pageUrl) ? pageUrl : fallbackUrl,
    duration:  formatDuration(seconds),
    durationSec: Math.floor(seconds),
    thumbnail: thumb && thumb.startsWith('http') ? thumb : null,
  };
}

// Las búsquedas de YouTube a veces devuelven un canal (id "UC…" de 24
// caracteres) o una playlist antes que los vídeos: eso no se puede reproducir.
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
function isVideoTrack(track) {
  return !!track && VIDEO_ID.test(videoId(track.url) ?? '');
}

/**
 * Ejecuta yt-dlp y devuelve las líneas de stdout.
 * @param {string[]} args
 * @param {number} timeoutMs
 */
function runYtdlp(args, timeoutMs = 30_000) {
  return new Promise((resolve, reject) => {
    const proc = spawn(YTDLP, [...YTDLP_BASE_ARGS, ...args], { windowsHide: true });
    proc.stdout.setEncoding('utf8'); // no parte caracteres multibyte entre trozos
    proc.stderr.setEncoding('utf8');
    let out = '';
    let err = '';
    const timer = setTimeout(() => { killYtdlp(proc); reject(new Error('yt-dlp timeout')); }, timeoutMs);
    proc.stdout.on('data', d => { out += d; });
    proc.stderr.on('data', d => { err += d; });
    proc.on('error', e => { clearTimeout(timer); reject(e); });
    proc.on('close', code => {
      clearTimeout(timer);
      if (code !== 0 && !out.trim()) return reject(new Error(err.trim().split('\n').pop() || `yt-dlp exit ${code}`));
      resolve(out.split(/\r?\n/).filter(l => l.trim()));
    });
  });
}

/** Fisher-Yates shuffle — in-place, O(n) */
function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

// ── Single track ──────────────────────────────────────────────────────────────

// Quien guarda las URLs directas de audio (MusicQueue, si están activadas).
// Con ella, una búsqueda de texto pide en la misma llamada a yt-dlp el primer
// resultado y su URL de audio: una sola llamada en vez de buscar y luego pedir
// la URL (yt-dlp tarda ~1,7 s solo en arrancar en Windows, más la búsqueda).
let streamSink = null;
function setStreamSink(fn) { streamSink = typeof fn === 'function' ? fn : null; }

/**
 * Busca y saca la URL de audio del primer resultado en una sola llamada.
 * Devuelve null si no sirve (canal, directo que no ha empezado, error…):
 * entonces se busca como siempre.
 */
async function searchWithStream(query) {
  let lines;
  try {
    lines = await runYtdlp([
      '--no-playlist', '--no-warnings', '-f', 'bestaudio',
      '--print', PRINT_FMT,
      '--print', 'urls', '--print', '%(http_headers)j', '--print', '%(available_at)s',
      '--', `ytsearch1:${query}`,
    ]);
  } catch (err) {
    console.debug('[Resolver] Búsqueda con audio falló, busco como siempre:', err.message);
    return null;
  }
  const i = lines.findIndex(l => l.includes('\t'));
  const track = i >= 0 ? lineToTrack(lines[i]) : null;
  if (!isVideoTrack(track)) return null;
  try {
    // require aquí: streamUrl.js usa este módulo (dependencia circular al cargar)
    const { parseResolveOutput } = require('./streamUrl');
    streamSink(track.url, parseResolveOutput(lines.slice(i + 1)));
  } catch {
    // sin URL de audio: se pedirá luego, como siempre
  }
  return track;
}

async function resolveTrack(query) {
  if (isSoundCloudUrl(query)) return resolveDirect(query);
  const isUrl  = YT_URL_REGEX.test(query) && !PLAYLIST_REGEX.test(query);
  if (!isUrl && streamSink) {
    const found = await searchWithStream(query);
    if (found) {
      console.log('[Resolver] Found:', found.title);
      return found;
    }
  }
  // Se piden varios resultados para saltar canales y playlists.
  const target = isUrl ? query : `ytsearch5:${query}`;
  const lines  = await runYtdlp([
    '--no-playlist', '--flat-playlist', '--no-warnings',
    '--print', PRINT_FMT,
    '--', target,
  ]);
  const track = lines.map(lineToTrack).find(t => isUrl ? t : isVideoTrack(t));
  if (!track) throw new Error('No results found for that query.');
  console.log(isUrl ? '[Resolver] Direct URL:' : '[Resolver] Found:', track.title);
  return track;
}

/** Enlace directo de otro sitio (SoundCloud): sin filtros de YouTube. */
async function resolveDirect(url) {
  const lines = await runYtdlp([
    '--no-playlist', '--flat-playlist', '--no-warnings',
    '--playlist-items', '1',
    '--print', DIRECT_FMT,
    '--', url,
  ]);
  const track = lines.map(l => directLineToTrack(l, url)).find(Boolean);
  if (!track) throw new Error('No results found for that link.');
  console.log('[Resolver] Direct URL:', track.title);
  return track;
}

/**
 * Plan B cuando YouTube falla: la misma canción en SoundCloud.
 * Quita lo típico de los títulos de YouTube ("(Official Video)", "[HD]"...).
 * @param {string} title
 * @returns {Promise<object[]>} candidatas (hay que descartar las de 30 s de prueba)
 */
async function searchSoundCloud(title, timeoutMs = 20_000) {
  const q = String(title ?? '')
    .replace(/[([【].*?[)\]】]/g, ' ')
    .replace(/\b(official|video|videoclip|lyrics?|audio|hd|4k|mv)\b/gi, ' ')
    .replace(/\s+/g, ' ').trim();
  if (q.length < 2) return [];
  const lines = await runYtdlp([
    '--flat-playlist', '--no-warnings',
    '--print', `${PRINT_FMT}\t%(url)s`,
    '--', `scsearch3:${q}`,
  ], timeoutMs);
  return lines.map(l => directLineToTrack(l, null))
    .filter(t => t?.url && /soundcloud\.com\//.test(t.url) && (!t.durationSec || t.durationSec >= 60));
}

// ── Búsqueda para el autocompletado ──────────────────────────────────────────

/**
 * Busca hasta `limit` vídeos en YouTube. Pensado para el autocompletado de
 * /play, que tiene 3 s para responder: por eso el tiempo límite es corto.
 */
async function searchTracks(query, limit = 5, timeoutMs = 2500) {
  const lines = await runYtdlp([
    '--flat-playlist', '--no-warnings',
    '--print', PRINT_FMT,
    '--', `ytsearch${limit + 2}:${query}`,
  ], timeoutMs);
  return lines.map(lineToTrack).filter(isVideoTrack).slice(0, limit);
}

// ── Autoplay ─────────────────────────────────────────────────────────────────

function videoId(url) {
  try {
    const u = new URL(url);
    if (u.hostname.endsWith('youtu.be')) return u.pathname.slice(1) || null;
    return u.searchParams.get('v');
  } catch {
    return null;
  }
}

/**
 * Canción parecida a `seed` usando el Mix automático de YouTube (RD<id>).
 * Evita las URLs de `history`.
 */
async function resolveRelated(seed, history = []) {
  const id = videoId(seed?.url);
  if (!id) return null;
  const lines = await runYtdlp([
    '--flat-playlist', '--no-warnings',
    '--playlist-items', '2-15',
    '--print', PRINT_FMT,
    '--', `https://www.youtube.com/watch?v=${id}&list=RD${id}`,
  ], 30_000);
  const seen = new Set(history.map(videoId).filter(Boolean));
  seen.add(id);
  return lines.map(lineToTrack).filter(isVideoTrack).find(t => !seen.has(videoId(t.url))) ?? null;
}

// ── Playlist ──────────────────────────────────────────────────────────────────

const PLAYLIST_FMT = PRINT_FMT + '\t%(playlist_title)s';
const PLAYLIST_CAP = 1000;

/**
 * Lista las entradas de una playlist con yt-dlp (--flat-playlist, sin descargar).
 * El título de la playlist viene en la 5.ª columna de cada línea.
 */
async function fetchPlaylistWithYtdlp(url) {
  const lines = await runYtdlp([
    '--flat-playlist', '--no-warnings',
    '--playlist-end', String(PLAYLIST_CAP),
    '--print', PLAYLIST_FMT,
    '--', url,
  ], 120_000);

  let title = 'Unknown Playlist';
  const entries = [];
  for (const line of lines) {
    const track = lineToTrack(line);
    if (!track) continue;
    const plTitle = line.split('\t')[4];
    if (plTitle && plTitle !== 'NA') title = plTitle;
    entries.push(track);
  }
  return { entries, title };
}

/**
 * Devuelve el primer track enseguida y encola el resto en lotes en segundo plano
 * mediante `onBatch`.
 * @param {string}   url
 * @param {boolean}  shouldShuffle
 * @param {(tracks: object[]) => void} onBatch
 * @returns {Promise<{ firstTrack: object, title: string, totalEstimate: number }>}
 */
async function resolvePlaylistLazy(url, shouldShuffle, onBatch) {
  console.log('[Resolver] Fetching playlist with yt-dlp:', url);

  const { entries, title } = await fetchPlaylistWithYtdlp(url);

  if (!entries.length) throw new Error('Playlist appears to be empty or private.');

  if (shouldShuffle) shuffle(entries);

  const firstTrack = entries[0];
  const rest       = entries.slice(1);

  console.log(`[Resolver] Playlist: "${title}" — ${entries.length} tracks — first: ${firstTrack.title}`);

  if (rest.length > 0) {
    setImmediate(() => {
      const BATCH = 50;
      for (let i = 0; i < rest.length; i += BATCH) {
        onBatch(rest.slice(i, i + BATCH));
      }
      console.log('[Resolver] Playlist fully queued.');
    });
  }

  return { firstTrack, title, totalEstimate: entries.length };
}

// ── Listas que se resuelven poco a poco (Spotify, sets de SoundCloud) ────────

const LAZY_CAP = 100;

/**
 * Enlaces de las canciones de un set de SoundCloud (hasta LAZY_CAP). En modo
 * plano yt-dlp no da los títulos, así que cada enlace se resuelve después.
 * @returns {Promise<{ title: string, urls: string[] }>}
 */
async function fetchSoundCloudSet(url) {
  const lines = await runYtdlp([
    '--flat-playlist', '--no-warnings',
    '--playlist-end', String(LAZY_CAP),
    '--print', '%(url)s\t%(webpage_url)s\t%(playlist_title)s',
    '--', url,
  ], 60_000);
  let title = 'SoundCloud';
  const urls = [];
  for (const line of lines) {
    const [entryUrl, pageUrl, plTitle] = line.split('\t');
    if (plTitle && plTitle !== 'NA') title = plTitle;
    const u = [pageUrl, entryUrl].find(x => x && /^https?:\/\//.test(x));
    if (u && !urls.includes(u)) urls.push(u);
  }
  if (!urls.length) throw new Error('Set appears to be empty or private.');
  return { title, urls };
}

/**
 * Como resolvePlaylistLazy, pero para listas de búsquedas o enlaces que aún
 * hay que pasar por yt-dlp uno a uno: resuelve el primero que funcione y el
 * resto en segundo plano, en orden, y los va encolando con `onBatch`.
 * Si `onBatch` devuelve false (la cola ya no existe), se deja de resolver.
 * @param {string[]} items búsquedas o URLs
 * @param {boolean} shouldShuffle
 * @param {(tracks: object[]) => (void|boolean)} onBatch
 * @param {{ title?: string, resolve?: (q: string) => Promise<object>, concurrency?: number }} [opts]
 * @returns {Promise<{ firstTrack: object, title: string, totalEstimate: number }>}
 */
async function resolveListLazy(items, shouldShuffle, onBatch, { title = 'Playlist', resolve = resolveTrack, concurrency = 4 } = {}) {
  const list = items.slice(0, LAZY_CAP);
  if (!list.length) throw new Error('Playlist appears to be empty.');
  if (shouldShuffle) shuffle(list);

  // La primera que funcione (se prueban unas pocas por si alguna falla).
  let firstTrack = null;
  let next = 0;
  while (!firstTrack && next < Math.min(list.length, 5)) {
    try { firstTrack = await resolve(list[next]); } catch (err) { console.warn('[Resolver] Salto:', list[next], '-', err.message); }
    next++;
  }
  if (!firstTrack) throw new Error('None of the playlist tracks could be found.');

  const rest = list.slice(next);
  if (rest.length) {
    setImmediate(async () => {
      let added = 0;
      for (let i = 0; i < rest.length; i += concurrency) {
        const results = await Promise.allSettled(rest.slice(i, i + concurrency).map(q => resolve(q)));
        const tracks = results.filter(r => r.status === 'fulfilled' && r.value).map(r => r.value);
        if (tracks.length) {
          if (onBatch(tracks) === false) { console.log('[Resolver] Cola cerrada; dejo de resolver la lista.'); return; }
          added += tracks.length;
        }
      }
      console.log(`[Resolver] "${title}": ${added + 1}/${list.length} canciones en cola.`);
    });
  }
  return { firstTrack, title, totalEstimate: list.length };
}

// Las playlists Radio/Mix de YouTube (RD..., RDMM, start_radio) son infinitas y
// autogeneradas: solo reproducimos el vídeo del enlace.
const RADIO_PLAYLIST_REGEX = /[?&]list=(RD|RDMM|RDEM|FL)[a-zA-Z0-9_-]*/;

function isPlaylistUrl(query) {
  if (!YT_URL_REGEX.test(query)) return false;
  if (!PLAYLIST_REGEX.test(query)) return false;
  if (RADIO_PLAYLIST_REGEX.test(query)) return false; // reject radio/mix playlists
  return true;
}

function isRadioUrl(query) {
  return YT_URL_REGEX.test(query) && RADIO_PLAYLIST_REGEX.test(query);
}

/** Quita list/start_radio/index de una URL de Radio/Mix y deja solo el vídeo. */
function cleanRadioUrl(query) {
  try {
    const u = new URL(/^https?:\/\//.test(query) ? query : `https://${query}`);
    for (const k of ['list', 'start_radio', 'index', 'pp']) u.searchParams.delete(k);
    return u.toString();
  } catch {
    return query;
  }
}

/** Detect shuffle flag — accepts "!play <url> shuffle" or "!play shuffle <url>" */
function extractShuffleFlag(args) {
  const shuffleIdx = args.findIndex(a => a.toLowerCase() === 'shuffle');
  if (shuffleIdx === -1) return { query: args.join(' '), shouldShuffle: false };
  const filtered = args.filter((_, i) => i !== shuffleIdx);
  return { query: filtered.join(' '), shouldShuffle: true };
}

module.exports = {
  resolveTrack,
  setStreamSink,
  searchSoundCloud,
  searchTracks,
  resolveRelated,
  videoId,
  isVideoTrack,
  YT_URL_REGEX,
  SOUNDCLOUD_URL_REGEX,
  isSoundCloudUrl,
  isSoundCloudSet,
  fetchSoundCloudSet,
  resolveListLazy,
  directLineToTrack,
  resolvePlaylistLazy,
  isPlaylistUrl,
  isRadioUrl,
  cleanRadioUrl,
  extractShuffleFlag,
  formatDuration,
  lineToTrack,
  shuffle,
};
