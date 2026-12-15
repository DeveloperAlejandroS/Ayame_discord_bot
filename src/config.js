'use strict';

// Configuración central del bot. Todo lo que antes estaba repartido por el
// código (prefijo, tiempos, rutas) sale de aquí, con valores por defecto y
// variables de entorno (.env) para cambiarlos.

const path = require('path');

function bool(value, fallback) {
  if (value === undefined || value === '') return fallback;
  return !/^(0|false|no|off)$/i.test(String(value).trim());
}

function int(value, fallback, { min = -Infinity, max = Infinity } = {}) {
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

const LOG_LEVELS = ['debug', 'info', 'warn', 'error'];

/**
 * Construye la configuración a partir de un objeto tipo process.env.
 * Es una función pura para poder probarla.
 * @param {Record<string, string|undefined>} env
 * @param {string} cwd carpeta base para las rutas relativas
 */
function loadConfig(env = process.env, cwd = process.cwd()) {
  const resolve = (p, def) => path.resolve(cwd, p || def);
  const logLevel = String(env.LOG_LEVEL || 'info').toLowerCase();

  return Object.freeze({
    token:        env.DISCORD_TOKEN || '',
    prefix:       (env.PREFIX || '!').trim() || '!',
    dataDir:      resolve(env.DATA_DIR, 'data'),
    slashCommands: bool(env.SLASH_COMMANDS, true),
    alertsEveryHours: int(env.ALERTS_EVERY_HOURS, 3, { min: 1, max: 48 }),
    idleTimeoutMs: int(env.IDLE_TIMEOUT_MIN, 3, { min: 1, max: 120 }) * 60 * 1000,

    log: Object.freeze({
      level:    LOG_LEVELS.includes(logLevel) ? logLevel : 'info',
      dir:      resolve(env.LOG_DIR, 'logs'),
      toFile:   bool(env.LOG_TO_FILE, true),
      keepDays: int(env.LOG_KEEP_DAYS, 7, { min: 1, max: 365 }),
    }),

    ytdlp: Object.freeze({
      path:            env.YTDLP_PATH || '',
      autoUpdate:      bool(env.YTDLP_AUTO_UPDATE, true),
      updateEveryHours: int(env.YTDLP_UPDATE_HOURS, 24, { min: 1, max: 24 * 30 }),
      // nightly recibe los arreglos para YouTube en horas; stable, en días
      channel:         ['stable', 'nightly', 'master'].includes(env.YTDLP_CHANNEL) ? env.YTDLP_CHANNEL : 'nightly',
      // si YouTube falla, buscar la canción en SoundCloud
      soundcloudFallback: bool(env.SOUNDCLOUD_FALLBACK, true),
    }),

    audio: Object.freeze({
      // ffmpeg lee la URL directa del audio (más rápido); false = siempre yt-dlp → ffmpeg
      directUrl: bool(env.AUDIO_DIRECT_URL, true),
      // iguala el volumen entre canciones (filtro loudnorm de ffmpeg)
      normalize: bool(env.AUDIO_NORMALIZE, true),
      // cómo se iguala: 'loudnorm' (el de siempre, ~115 MB y ~2 % de CPU por
      // canción) o 'light' (dynaudnorm: ~25 MB y casi nada de CPU; suena algo distinto)
      normalizeMode: String(env.AUDIO_NORMALIZE_MODE ?? '').trim().toLowerCase() === 'light' ? 'light' : 'loudnorm',
      // salta las partes sin música de los videoclips (SponsorBlock)
      sponsorBlock: bool(env.SPONSORBLOCK, true),
    }),

    cards: Object.freeze({
      // mensajes de Discord como tarjetas dibujadas (estilo launcher); false = embeds de siempre
      enabled: bool(env.CARDS, true),
      // carpeta con el arte de Ayame para las tarjetas (nowplaying.png, deals.png, ...)
      artDir:  resolve(env.CARD_ART_DIR, 'art'),
      // cada cuántos segundos se redibuja la barra de progreso de "Now playing"
      refreshSec: int(env.CARDS_REFRESH_SEC, 20, { min: 10, max: 300 }),
      // el reproductor vuelve a bajar al final del canal cuando quedan mensajes debajo
      stickyPlayer: bool(env.STICKY_PLAYER, true),
      // el aviso "Added to queue" se borra solo tras estos segundos (0 = nunca)
      addedTtlSec: int(env.ADDED_TTL_SEC, 15, { min: 0, max: 3600 }),
    }),

    tts: Object.freeze({
      engine: ['google', 'windows'].includes(env.TTS_ENGINE) ? env.TTS_ENGINE : 'google',
      lang:   /^[a-z]{2}(-[A-Za-z]{2})?$/.test(env.TTS_LANG ?? '') ? env.TTS_LANG : 'es',
    }),

    api: Object.freeze({
      enabled:  bool(env.API_ENABLED, true),
      host:     '127.0.0.1', // solo local: nunca se expone a la red
      port:     int(env.API_PORT, 47823, { min: 0, max: 65535 }),
      infoFile: resolve(env.API_INFO_FILE, '.ayame-api.json'),
    }),

    // Spotify (opcional): con estas claves se leen artista y título por la Web API
    // y funcionan también los enlaces de álbumes y playlists.
    spotify: Object.freeze({
      clientId:     env.SPOTIFY_CLIENT_ID || '',
      clientSecret: env.SPOTIFY_CLIENT_SECRET || '',
    }),

    launcher: Object.freeze({
      guildId:       env.LAUNCHER_GUILD_ID || '',
      textChannelId: env.LAUNCHER_TEXT_CHANNEL_ID || '',
      fromLauncher:  env.AYAME_LAUNCHER === '1',
    }),
  });
}

let cached = null;

module.exports = {
  loadConfig,
  LOG_LEVELS,
  /** Configuración del proceso (se lee una vez, después de cargar .env). */
  get config() { return (cached ??= loadConfig()); },
};
