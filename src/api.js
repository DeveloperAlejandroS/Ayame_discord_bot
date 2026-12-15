'use strict';

// API local para el launcher.
//
// Escucha SOLO en 127.0.0.1 y exige un token que se genera en cada arranque.
// El puerto y el token se guardan en .ayame-api.json, en la carpeta del bot,
// para que el launcher (que corre en el mismo PC) los lea. Sustituye al
// archivo .play-trigger y al análisis de líneas [AYAME:...] del stdout, que
// siguen funcionando por compatibilidad.
//
// Rutas (todas con "Authorization: Bearer <token>"; en /events vale ?token=).
// Los cuerpos JSON tienen un máximo de 16 KB (413 si se pasan). Los errores
// responden { ok: false, error: "..." } con 400 (petición mal formada), 401
// (token), 403 (host), 404 (ruta o servidor desconocido), 409 (ocupado o no
// se pudo), 413, 500 o 503 (el bot aún está arrancando).
//
//   GET  /health   estado general: { ok, version, uptimeSec, user, guilds, node,
//                  ytdlp: { path, version, autoUpdate }, ffmpeg: "7.1" | null }
//                  (la versión de ffmpeg se calcula una vez y se guarda)
//   GET  /status   { ready, queues: [...], filters: ["bassboost", ...] }
//                  filters = nombres de filtros que acepta /control "filter"
//   POST /play     { "query": "...", "guildId"?: "..." }
//                  query admite búsquedas y enlaces de YouTube, SoundCloud y
//                  Spotify (canciones; álbumes/playlists con claves de Spotify)
//   POST /control  { "action": "skip|stop|pause|resume|replay|clear", "guildId"?: "..." }
//                  { "action": "volume", "value": 0-200 } · { "action": "seek", "seconds": 90 }
//                  { "action": "remove", "index": 1 } · { "action": "move", "from": 3, "to": 1 }
//                  { "action": "filter", "name": "nightcore" | null } · { "action": "autoplay", "enabled": true }
//   GET  /events   Server-Sent Events: hello, track, queue, idle, skip, state, log
//
//   POST /ytdlp/update  ejecuta ya `yt-dlp -U` (el mismo actualizador que el automático)
//                  → 200 { ok: boolean, version: string|null, message: string }
//                  ok = actualizado o ya al día; 409 si ya hay una actualización en marcha
//   GET  /history?limit=N  (por defecto 30, máximo 100; 400 si no es un número)
//                  → { items: [{ guildId, guildName, title, url, duration, durationSec,
//                                thumbnail, requester, playedAt }] }, la más reciente primero.
//                  Se apunta cada canción al empezar a sonar (últimas 100, en data/history.json).
//   GET  /alerts   → { everyHours, lastCheck: ISO|null, nextCheck: ISO|null,
//                      free:  [{ title, url, store, endsAt: ISO|null, image: url|null }],
//                      deals: [{ title, url, store, discount, price, normalPrice, image: url|null }],
//                      guilds: [{ guildId, guildName, enabled, channelId: id|null, minDiscount,
//                                 channels: [{ id, name }] }] }
//                  free/deals = lo que encontró la última revisión (vacío si aún no hubo);
//                  channels = canales de texto del servidor donde el bot puede publicar;
//                  enabled = avisos activos (no pausados y con canal).
//   POST /alerts/check  revisa ya las tiendas y publica lo nuevo en los canales
//                  configurados, como la revisión programada
//                  → 200 { ok: true, free: n, deals: n } (n = cuántos encontró la revisión,
//                  lo mismo que luego lista GET /alerts); 409 si ya hay una revisión en marcha
//   POST /alerts/config { guildId, enabled?: boolean, channelId?: string|null, minDiscount?: 0-100 }
//                  → 200 con el servidor actualizado (misma forma que en GET /alerts).
//                  400 si algo no es válido (ids = /^\d{5,25}$/, el canal debe ser de texto,
//                  de ese servidor y con permisos; enabled: true exige un canal); 404 si el
//                  servidor no existe. channelId: null quita el canal (= avisos apagados).

const http   = require('http');
const crypto = require('crypto');
const fs     = require('fs');

const { FILTERS } = require('./filters');

const MAX_BODY = 16 * 1024;
const ACTIONS  = new Set(['skip', 'stop', 'pause', 'resume', 'volume', 'seek', 'replay', 'remove', 'move', 'clear', 'filter', 'autoplay', 'back', 'loop', 'sleep']);
const FILTER_NAMES = Object.freeze(Object.keys(FILTERS));
const SNOWFLAKE = /^\d{5,25}$/;
const HISTORY_DEFAULT = 30;
const HISTORY_MAX = 100;

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

/** ?limit= de /history: por defecto 30, entre 1 y 100. */
function parseHistoryLimit(raw) {
  if (raw === null || raw === '') return HISTORY_DEFAULT;
  if (!/^\d+$/.test(raw)) throw new HttpError(400, '"limit" debe ser un número');
  return Math.min(HISTORY_MAX, Math.max(1, Number(raw)));
}

/** Valida el cuerpo de POST /alerts/config y devuelve { guildId, patch }. */
function parseAlertsConfig(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'el cuerpo debe ser un objeto JSON');
  const { guildId, enabled, channelId, minDiscount } = body;
  if (typeof guildId !== 'string' || !SNOWFLAKE.test(guildId)) throw new HttpError(400, '"guildId" no es un id válido');
  const patch = {};
  if (enabled !== undefined) {
    if (typeof enabled !== 'boolean') throw new HttpError(400, '"enabled" debe ser true o false');
    patch.enabled = enabled;
  }
  if (channelId !== undefined) {
    if (channelId !== null && (typeof channelId !== 'string' || !SNOWFLAKE.test(channelId))) {
      throw new HttpError(400, '"channelId" debe ser un id válido o null');
    }
    patch.channelId = channelId;
  }
  if (minDiscount !== undefined) {
    if (typeof minDiscount !== 'number' || !Number.isFinite(minDiscount) || minDiscount < 0 || minDiscount > 100) {
      throw new HttpError(400, '"minDiscount" debe ser un número de 0 a 100');
    }
    patch.minDiscount = minDiscount;
  }
  return { guildId, patch };
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > MAX_BODY) { reject(new HttpError(413, 'cuerpo demasiado grande')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(new HttpError(400, 'JSON no válido')); }
    });
    req.on('error', reject);
  });
}

/**
 * @param {object} opts
 * @param {string} [opts.host]
 * @param {number} [opts.port]  0 = puerto libre cualquiera
 * @param {string} [opts.token] si no se da, se genera
 * @param {import('events').EventEmitter} opts.bus eventos a reenviar por /events
 * @param {{ health(): any, status(): any, play(q: string, guildId?: string): Promise<any>,
 *           control(action: string, guildId?: string): any,
 *           updateYtdlp?(): Promise<{ ok: boolean, version: string|null, message: string }>,
 *           history?(limit: number): any[], alerts?(): any,
 *           checkAlerts?(): Promise<{ ok: boolean, free: number, deals: number }>,
 *           alertsConfig?(guildId: string, patch: object): any }} opts.adapter
 * Los métodos del adaptador pueden lanzar errores con `status` (400, 404, 409, 503).
 */
function createApi({ host = '127.0.0.1', port = 0, token, bus, adapter, logger }) {
  token ??= crypto.randomBytes(24).toString('hex');
  const clients = new Set();
  let boundPort = null;
  const busy = new Set(); // tareas largas en marcha (una de cada a la vez)

  /** Ejecuta `fn` sin permitir dos a la vez con la misma clave (409). */
  async function exclusive(key, fn) {
    if (busy.has(key)) throw new HttpError(409, 'ya hay una en marcha; espera a que termine');
    busy.add(key);
    try { return await fn(); } finally { busy.delete(key); }
  }

  function need(name) {
    if (typeof adapter[name] !== 'function') throw new HttpError(501, 'no disponible');
    return (...args) => adapter[name](...args);
  }

  const statusPayload = async () => ({ ...(await adapter.status()), filters: [...FILTER_NAMES] });

  function send(res, status, body) {
    const data = JSON.stringify(body);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(data);
  }

  function allowedHost(req) {
    // Protege frente a DNS rebinding: solo se acepta el host local exacto.
    const h = (req.headers.host || '').toLowerCase();
    return h === `127.0.0.1:${boundPort}` || h === `localhost:${boundPort}`;
  }

  function authorized(req, url) {
    const header = req.headers.authorization || '';
    const given  = header.startsWith('Bearer ') ? header.slice(7) : url.searchParams.get('token');
    return !!given && safeEqual(given, token);
  }

  function broadcast(event, data) {
    if (!clients.size) return;
    const chunk = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of clients) res.write(chunk);
  }

  const forward = ['track', 'queue', 'idle', 'skip', 'state'].map(ev => {
    const fn = data => broadcast(ev, data);
    bus?.on(ev, fn);
    return [ev, fn];
  });
  const onLog = line => broadcast('log', line);
  logger?.on('line', onLog);

  const server = http.createServer(async (req, res) => {
    // CORS abierto: sin el token no se puede hacer nada, y el token solo está
    // en un archivo local. Así la UI del launcher puede llamar directamente.
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');

    try {
      if (!allowedHost(req)) throw new HttpError(403, 'host no permitido');
      if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }

      const url = new URL(req.url, `http://${req.headers.host}`);
      if (!authorized(req, url)) throw new HttpError(401, 'token no válido');

      const route = `${req.method} ${url.pathname}`;
      switch (route) {
        case 'GET /health': return send(res, 200, await adapter.health());
        case 'GET /status': return send(res, 200, await statusPayload());

        case 'POST /play': {
          const body  = await readJson(req);
          const query = typeof body.query === 'string' ? body.query.trim() : '';
          if (!query) throw new HttpError(400, 'falta "query"');
          if (query.length > 500) throw new HttpError(400, '"query" demasiado larga');
          const result = await adapter.play(query, body.guildId);
          return send(res, result?.ok === false ? 409 : 200, result ?? { ok: true });
        }

        case 'POST /control': {
          const body = await readJson(req);
          if (!ACTIONS.has(body.action)) throw new HttpError(400, `"action" debe ser: ${[...ACTIONS].join(', ')}`);
          const result = await adapter.control(body.action, body.guildId, body);
          return send(res, result?.ok === false ? 409 : 200, result ?? { ok: true });
        }

        case 'GET /guilds': return send(res, 200, await adapter.guilds());

        case 'POST /settings': {
          const body = await readJson(req);
          if (typeof body.guildId !== 'string' || !/^\d{5,25}$/.test(body.guildId)) throw new HttpError(400, 'falta "guildId"');
          const result = await adapter.updateSettings(body.guildId, body.settings ?? {});
          return send(res, result?.ok === false ? 409 : 200, result ?? { ok: true });
        }

        case 'POST /alerts/run': {
          const body = await readJson(req);
          const result = await adapter.runAlerts(typeof body.guildId === 'string' ? body.guildId : undefined);
          return send(res, result?.ok === false ? 409 : 200, result ?? { ok: true });
        }

        case 'GET /events': {
          res.writeHead(200, {
            'Content-Type':  'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-store',
            Connection:      'keep-alive',
          });
          res.write(`event: hello\ndata: ${JSON.stringify(await statusPayload())}\n\n`);
          clients.add(res);
          const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
          req.on('close', () => { clearInterval(ping); clients.delete(res); });
          return;
        }

        case 'POST /ytdlp/update': {
          await readJson(req); // el cuerpo no se usa, pero se respeta el límite
          const update = need('updateYtdlp');
          return send(res, 200, await exclusive('ytdlp', () => update()));
        }

        case 'GET /history': {
          const limit = parseHistoryLimit(url.searchParams.get('limit'));
          const items = await need('history')(limit);
          return send(res, 200, { items: items ?? [] });
        }

        case 'GET /alerts': return send(res, 200, await need('alerts')());

        case 'POST /alerts/check': {
          await readJson(req);
          const check = need('checkAlerts');
          return send(res, 200, await exclusive('alerts', () => check()));
        }

        case 'POST /alerts/config': {
          const { guildId, patch } = parseAlertsConfig(await readJson(req));
          return send(res, 200, await need('alertsConfig')(guildId, patch));
        }

        default: throw new HttpError(404, 'ruta no encontrada');
      }
    } catch (err) {
      const status = err.status ?? 500;
      if (status === 500) console.error('[API]', err);
      if (!res.headersSent) send(res, status, { ok: false, error: status === 500 ? 'error interno' : err.message });
      else res.end();
    }
  });

  return {
    token,
    get port() { return boundPort; },
    listen() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.off('error', reject);
          boundPort = server.address().port;
          resolve(boundPort);
        });
      });
    },
    close() {
      for (const [ev, fn] of forward) bus?.off(ev, fn);
      logger?.off('line', onLog);
      for (const res of clients) res.end();
      clients.clear();
      return new Promise(resolve => server.close(() => resolve()));
    },
    /** Escribe puerto y token para el launcher (solo legible por el usuario). */
    writeInfoFile(file) {
      const info = { port: boundPort, token, pid: process.pid, startedAt: new Date().toISOString() };
      fs.writeFileSync(file, JSON.stringify(info, null, 2) + '\n', { mode: 0o600 });
      return info;
    },
  };
}

/** Arranca en el puerto pedido; si está ocupado, en uno libre. */
async function startApi(opts) {
  const api = createApi(opts);
  try {
    await api.listen();
    return api;
  } catch (err) {
    await api.close(); // suelta los oyentes del bus
    if (err.code !== 'EADDRINUSE' || !opts.port) throw err;
    console.warn(`[API] Puerto ${opts.port} ocupado; uso uno libre.`);
    const fallback = createApi({ ...opts, port: 0, token: api.token });
    await fallback.listen();
    return fallback;
  }
}

module.exports = { createApi, startApi, HttpError, parseAlertsConfig, parseHistoryLimit, FILTER_NAMES };
