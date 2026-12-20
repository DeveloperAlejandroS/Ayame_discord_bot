'use strict';

// URL directa del audio de una pista (la de googlevideo que da `yt-dlp -g`).
//
// Con la URL directa, ffmpeg abre el audio él solo: no hay que esperar a que
// yt-dlp arranque y extraiga la página cada vez, y el seek (-ss antes de -i)
// pide justo el trozo que hace falta en lugar de descargar desde el principio.
// Las URLs caducan (parámetro `expire=` en segundos unix), así que se guardan
// en una caché y se renuevan unos minutos antes de que caduquen.

const { spawn } = require('child_process');
const { YTDLP, YTDLP_BASE_ARGS, killYtdlp } = require('./ytdlp');
const { videoId } = require('./resolver');

const DEFAULT_TTL_MS    = 30 * 60 * 1000; // URLs sin `expire=`
const DEFAULT_MARGIN_MS = 5 * 60 * 1000;  // se renueva 5 min antes de caducar
const NEGATIVE_TTL_MS   = 10 * 60 * 1000; // vídeos que no se pueden reproducir
const RESOLVE_TIMEOUT_MS = 20_000;
const MAX_WAIT_MS        = 15_000; // como mucho se espera esto a que la URL esté disponible

/**
 * Momento (ms unix) en que caduca una URL de googlevideo, o null si no lo dice.
 * Acepta `?expire=1700000000` y la forma con barras `/expire/1700000000/` de los
 * manifiestos de directos.
 * @param {string} url
 * @returns {number|null}
 */
function parseExpiry(url) {
  if (typeof url !== 'string' || !url) return null;
  let raw = null;
  try {
    raw = new URL(url).searchParams.get('expire');
  } catch {
    return null;
  }
  if (!raw) raw = /\/expire\/(\d+)(?:\/|$)/.exec(url)?.[1] ?? null;
  if (!raw || !/^\d+$/.test(raw)) return null;
  const sec = Number(raw);
  return sec > 0 ? sec * 1000 : null;
}

/**
 * Interpreta la salida de
 * `yt-dlp --print urls --print %(http_headers)j --print %(available_at)s`.
 *
 * `availableAt` (ms unix o null): YouTube da algunas URLs (cliente tv) que no
 * se pueden abrir hasta unos segundos después; antes devuelven 403. yt-dlp lo
 * respeta ("Sleeping 4.00 seconds as required by the site"); ffmpeg no, así
 * que hay que esperar nosotros.
 * @param {string[]} lines
 * @returns {{ url: string, headers: Record<string, string>, availableAt: number|null }}
 */
function parseResolveOutput(lines) {
  const clean = lines.map(l => l.trim()).filter(Boolean);
  const url = clean.find(l => /^https?:\/\//i.test(l));
  if (!url) throw new Error('yt-dlp no devolvió ninguna URL de audio');
  let headers = {};
  const json = clean.find(l => l.startsWith('{'));
  if (json) {
    try {
      const obj = JSON.parse(json);
      for (const [k, v] of Object.entries(obj ?? {})) {
        // Nada de saltos de línea: irían tal cual a la cabecera HTTP de ffmpeg.
        if (typeof v === 'string' && !/[\r\n]/.test(k + v)) headers[k] = v;
      }
    } catch {
      headers = {};
    }
  }
  const at = clean.find(l => /^\d{9,11}(\.\d+)?$/.test(l));
  const availableAt = at ? Math.round(Number(at) * 1000) : null;
  return { url, headers, availableAt };
}

/** Milisegundos que faltan para poder abrir la URL (0 si ya se puede). */
function waitMsFor(entry, now = Date.now()) {
  const at = entry?.availableAt;
  if (!Number.isFinite(at)) return 0;
  return Math.min(MAX_WAIT_MS, Math.max(0, at - now));
}

// Errores de yt-dlp que no se arreglan reintentando por otro camino.
const PERMANENT_PATTERNS = [
  /video (is )?unavailable/i,
  /private video/i,
  /sign in to confirm your age/i,
  /this live event will begin/i,
  /has been removed/i,
  /copyright/i,
  /is not a valid url/i,
  /unsupported url/i,
];

function isPermanentError(text) {
  return PERMANENT_PATTERNS.some(re => re.test(String(text ?? '')));
}

/**
 * Motivo corto, en español, de por qué no se pudo reproducir una pista, a partir
 * de lo que escribieron yt-dlp/ffmpeg.
 * @param {string} raw
 */
function failureReason(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return 'terminó sin audio';
  if (/yt-dlp not found|yt-dlp no está instalado/i.test(text)) return 'yt-dlp no está instalado';
  if (/ffmpeg no está instalado/i.test(text)) return 'ffmpeg no está instalado';
  if (/sign in to confirm your age/i.test(text)) return 'tiene restricción de edad';
  if (/sign in to confirm you.re not a bot/i.test(text)) return 'YouTube pide confirmar que no eres un bot (pon un cookies.txt de YouTube en la carpeta del bot)';
  if (/private video/i.test(text)) return 'el vídeo es privado';
  if (/video (is )?unavailable/i.test(text)) return 'el vídeo no está disponible';
  if (/this live event will begin/i.test(text)) return 'es un directo que aún no ha empezado';
  if (/has been removed|copyright/i.test(text)) return 'el vídeo se ha eliminado';
  if (/is not a valid url|unsupported url/i.test(text)) return 'la URL no es válida';
  if (/requested format is not available/i.test(text)) return 'no hay formato de audio disponible';
  if (/\b403\b|forbidden/i.test(text)) return 'YouTube rechazó la descarga (403)';
  if (/yt-dlp timeout/i.test(text)) return 'yt-dlp tardó demasiado en responder';
  // Lo más útil suele ser la última línea "ERROR: ..." de yt-dlp.
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const line = [...lines].reverse().find(l => /^ERROR:/i.test(l)) ?? lines[lines.length - 1];
  const short = line.replace(/^ERROR:\s*/i, '').replace(/^\[[^\]]+\]\s*[\w-]+:\s*/, '');
  return short.length > 150 ? `${short.slice(0, 147)}...` : short;
}

/**
 * Pide a yt-dlp la URL directa del mejor audio y sus cabeceras HTTP.
 * @param {string} pageUrl
 * @returns {Promise<{ url: string, headers: Record<string, string> }>}
 */
function resolveStreamUrl(pageUrl, timeoutMs = RESOLVE_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const args = [
      ...YTDLP_BASE_ARGS,
      '-f', 'bestaudio', '--no-playlist', '--no-warnings',
      '--print', 'urls', '--print', '%(http_headers)j', '--print', '%(available_at)s',
      '--', pageUrl,
    ];
    let proc;
    try {
      proc = spawn(YTDLP, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      return reject(err);
    }
    proc.stdout.setEncoding('utf8');
    proc.stderr.setEncoding('utf8');
    let out = '';
    let err = '';
    let done = false;
    const finish = fn => { if (done) return; done = true; clearTimeout(timer); fn(); };
    const timer = setTimeout(() => finish(() => { killYtdlp(proc); reject(new Error('yt-dlp timeout')); }), timeoutMs);
    proc.stdout.on('data', d => { out += d; });
    proc.stderr.on('data', d => { err += d; });
    proc.on('error', e => finish(() => reject(new Error(e.code === 'ENOENT' ? 'yt-dlp not found' : e.message))));
    proc.on('close', code => finish(() => {
      if (code !== 0) return reject(new Error(err.trim() || `yt-dlp exit ${code}`));
      try { resolve(parseResolveOutput(out.split(/\r?\n/))); } catch (e) { reject(new Error(`${e.message}${err.trim() ? `: ${err.trim()}` : ''}`)); }
    }));
  });
}

/**
 * Clave de la caché: el ID del vídeo si es de YouTube (así `youtu.be/x`,
 * `watch?v=x&t=30` y `watch?v=x` comparten entrada), si no la URL tal cual.
 */
function cacheKey(pageUrl) {
  const id = videoId(pageUrl);
  return id && /^[A-Za-z0-9_-]{11}$/.test(id) ? `yt:${id}` : String(pageUrl);
}

/**
 * Caché de URLs directas por URL de la pista, con caducidad.
 * Las peticiones simultáneas de la misma pista comparten un único yt-dlp.
 */
class StreamUrlCache {
  /**
   * @param {{ resolver?: (pageUrl: string) => Promise<{url: string, headers?: object}>,
   *           now?: () => number, marginMs?: number, ttlMs?: number,
   *           negativeTtlMs?: number, max?: number }} opts
   */
  constructor(opts = {}) {
    this.resolver      = opts.resolver ?? resolveStreamUrl;
    this.now           = opts.now ?? Date.now;
    this.marginMs      = opts.marginMs ?? DEFAULT_MARGIN_MS;
    this.ttlMs         = opts.ttlMs ?? DEFAULT_TTL_MS;
    this.negativeTtlMs = opts.negativeTtlMs ?? NEGATIVE_TTL_MS;
    this.max           = opts.max ?? 100;
    this._entries  = new Map(); // pageUrl → { url, headers, expiresAt } | { error, expiresAt }
    this._inflight = new Map(); // pageUrl → Promise
  }

  /** Entrada válida (que no caduca en los próximos marginMs), o null. */
  get(pageUrl) {
    const key = cacheKey(pageUrl);
    const e = this._entries.get(key);
    if (!e || e.error) return null;
    if (e.expiresAt - this.now() <= this.marginMs) {
      this._entries.delete(key);
      return null;
    }
    return { url: e.url, headers: e.headers, availableAt: e.availableAt ?? null };
  }

  /** Error recordado de una pista que no se puede reproducir, o null. */
  getError(pageUrl) {
    const key = cacheKey(pageUrl);
    const e = this._entries.get(key);
    if (!e?.error) return null;
    if (e.expiresAt <= this.now()) { this._entries.delete(key); return null; }
    return e.error;
  }

  set(pageUrl, { url, headers = {}, availableAt = null }) {
    const expiresAt = parseExpiry(url) ?? this.now() + this.ttlMs;
    this._store(pageUrl, { url, headers, expiresAt, availableAt });
  }

  invalidate(pageUrl) {
    this._entries.delete(cacheKey(pageUrl));
  }

  /**
   * URL directa de la pista: de la caché o pidiéndola a yt-dlp.
   * @returns {Promise<{ url: string, headers: Record<string, string> }>}
   */
  resolve(pageUrl) {
    const hit = this.get(pageUrl);
    if (hit) return Promise.resolve(hit);
    const known = this.getError(pageUrl);
    if (known) return Promise.reject(new Error(known));
    const key = cacheKey(pageUrl);
    const running = this._inflight.get(key);
    if (running) return running;

    const p = Promise.resolve()
      .then(() => this.resolver(pageUrl))
      .then(res => {
        this.set(pageUrl, res);
        return this.get(pageUrl) ?? { url: res.url, headers: res.headers ?? {}, availableAt: res.availableAt ?? null };
      }, err => {
        const msg = err?.message ?? String(err);
        if (isPermanentError(msg)) {
          this._store(pageUrl, { error: msg, expiresAt: this.now() + this.negativeTtlMs });
        }
        throw err;
      })
      .finally(() => this._inflight.delete(key));
    this._inflight.set(key, p);
    return p;
  }

  /** Igual que resolve(), en segundo plano y sin errores. */
  prefetch(pageUrl) {
    if (!pageUrl || this.get(pageUrl) || this.getError(pageUrl) || this._inflight.has(cacheKey(pageUrl))) return;
    const started = this.now();
    this.resolve(pageUrl).then(
      () => console.debug(`[StreamUrl] URL directa preparada en ${this.now() - started} ms`),
      err => console.debug('[StreamUrl] No se pudo preparar la URL directa:', err.message),
    );
  }

  get size() { return this._entries.size; }

  _store(pageUrl, entry) {
    const key = cacheKey(pageUrl);
    this._entries.delete(key); // al final del orden de inserción
    this._entries.set(key, entry);
    while (this._entries.size > this.max) {
      this._entries.delete(this._entries.keys().next().value);
    }
  }
}

module.exports = {
  parseExpiry,
  parseResolveOutput,
  waitMsFor,
  isPermanentError,
  failureReason,
  resolveStreamUrl,
  cacheKey,
  StreamUrlCache,
};
