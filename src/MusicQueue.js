'use strict';

const {
  createAudioPlayer,
  createAudioResource,
  AudioPlayerStatus,
  VoiceConnectionStatus,
  entersState,
  joinVoiceChannel,
  StreamType,
} = require('@discordjs/voice');
const { spawn } = require('child_process');
const { PassThrough } = require('stream');
const { EventEmitter } = require('events');
const { YTDLP, YTDLP_BASE_ARGS, killYtdlp } = require('./ytdlp');
const { config } = require('./config');
const bus = require('./bus');
const { getFilter } = require('./filters');
const { resolveRelated, searchSoundCloud, videoId, setStreamSink } = require('./resolver');
const { youtubeHealth, isYoutubeBlock } = require('./youtubeHealth');

const isYouTube = url => !!videoId(url);
const sponsorBlock = require('./sponsorblock');
const { reply } = require('./personality');
const { StreamUrlCache, isPermanentError, failureReason, waitMsFor } = require('./streamUrl');

// ── Helpers ───────────────────────────────────────────────────────────────────

const EPIPE_SUPPRESS = err => { if (err.code !== 'EPIPE') console.debug('[pipe]', err.message); };

function silentKill(proc, kill = p => p.kill('SIGKILL')) {
  if (!proc || proc.killed) return;
  try { proc.stdout?.destroy(); proc.stdin?.destroy(); kill(proc); } catch {}
}

/** Cabeceras HTTP en el formato de la opción -headers de ffmpeg. */
function headerLines(headers = {}) {
  return Object.entries(headers)
    .filter(([k, v]) => typeof v === 'string' && !/[\r\n]/.test(k + v))
    .map(([k, v]) => `${k}: ${v}\r\n`)
    .join('');
}

/**
 * Argumentos de ffmpeg. Sale PCM crudo: el volumen se aplica después, al
 * vuelo, sin reabrir la canción.
 *
 * Sin `input` lee de la tubería (yt-dlp → ffmpeg). Con `input` = { url, headers }
 * abre la URL directa: el -ss va antes de -i, así que salta pidiendo solo el
 * trozo necesario, y -reconnect recupera los cortes de conexión.
 * @param {{ seekSec?: number, filter?: string|null,
 *           input?: { url: string, headers?: Record<string, string> }|null }} opts
 */
// Volumen igualado: EBU R128 a -16 LUFS, en una pasada (sirve en directo).
const NORMALIZE_AF = 'loudnorm=I=-16:TP=-1.5:LRA=11';
// Alternativa ligera (AUDIO_NORMALIZE_MODE=light): ajusta la ganancia por tramos
// de 150 ms mirando ~1 s alrededor. Mucha menos RAM y CPU que loudnorm.
const NORMALIZE_LIGHT_AF = 'dynaudnorm=f=150:g=15:p=0.9:m=8';
const normalizeFilter = () => (config.audio.normalizeMode === 'light' ? NORMALIZE_LIGHT_AF : NORMALIZE_AF);

function ffmpegArgs({ seekSec = 0, filter = null, input = null, normalize = config.audio.normalize } = {}) {
  const args = [];
  if (input?.url) {
    args.push('-nostdin', '-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '5');
    const h = headerLines(input.headers);
    if (h) args.push('-headers', h);
  }
  if (seekSec > 0) args.push('-ss', String(seekSec)); // con tubería, ffmpeg descarta hasta ahí
  args.push('-i', input?.url ? input.url : 'pipe:0', '-vn');
  const f = getFilter(filter);
  const af = [f?.af, normalize ? normalizeFilter() : null].filter(Boolean).join(',');
  if (af) args.push('-af', af);
  args.push(
    '-f', 's16le', '-ar', '48000', '-ac', '2',
    '-loglevel', 'error', 'pipe:1',
  );
  return args;
}

/** Crea un recurso de audio con volumen ajustable. */
function makeResource(stream, volumePercent) {
  const resource = createAudioResource(stream, { inputType: StreamType.Raw, inlineVolume: true });
  resource.volume?.setVolume(volumePercent / 100);
  return resource;
}

/**
 * Espera a que el recurso tenga audio listo, sin consumirlo.
 * @returns {Promise<boolean>} false si el stream terminó o no llegó a tiempo
 */
function waitForAudio(resource, timeoutMs = 30_000) {
  return new Promise(resolve => {
    const started = Date.now();
    const check = () => {
      const ps = resource.playStream;
      if (ps.destroyed || ps.readableEnded) return resolve(false);
      if (ps.readableLength > 0) return resolve(true);
      if (Date.now() - started > timeoutMs) return resolve(false);
      setTimeout(check, 50);
    };
    check();
  });
}

const DIRECT_OPEN_TIMEOUT_MS = 15_000; // si ffmpeg no da audio en este tiempo, se usa yt-dlp

// URLs directas compartidas por todos los servidores.
const streamUrls = new StreamUrlCache();
// Las búsquedas de texto traen ya la URL de audio del resultado: se guarda aquí.
if (config.audio.directUrl) setStreamSink((pageUrl, entry) => streamUrls.set(pageUrl, entry));

/** ffmpeg leyendo la URL directa del audio, sin yt-dlp de por medio. */
function spawnDirect(input, opts, note) {
  const ffmpeg = spawn('ffmpeg', ffmpegArgs({ ...opts, input }), { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  ffmpeg.stdout.on('error', EPIPE_SUPPRESS);
  ffmpeg.on('error', err => note('ffmpeg', err.code === 'ENOENT' ? 'ffmpeg no está instalado' : err.message));
  ffmpeg.stderr.on('data', d => note('ffmpeg', d));
  return { stream: ffmpeg.stdout, proc: ffmpeg, openTimeoutMs: DIRECT_OPEN_TIMEOUT_MS, kill: () => silentKill(ffmpeg) };
}

/** Método clásico: yt-dlp descarga y le pasa el audio a ffmpeg por una tubería. */
function spawnPipe(url, opts, note) {
  const ytdlp = spawn(YTDLP, [...YTDLP_BASE_ARGS, '-f', 'bestaudio', '--no-playlist', '--quiet', '-o', '-', '--', url], { windowsHide: true });
  const ffmpeg = spawn('ffmpeg', ffmpegArgs(opts), { windowsHide: true });

  ytdlp.stdout.on('error', EPIPE_SUPPRESS);
  ffmpeg.stdin.on('error', EPIPE_SUPPRESS);
  ffmpeg.stdout.on('error', EPIPE_SUPPRESS);
  ffmpeg.on('error', err => note('ffmpeg', err.code === 'ENOENT' ? 'ffmpeg no está instalado' : err.message));

  ytdlp.stdout.pipe(ffmpeg.stdin);

  ytdlp.on('error', err => {
    note('yt-dlp', err.code === 'ENOENT' ? 'yt-dlp not found' : err.message);
    try { ffmpeg.stdin.end(); } catch {}
  });
  ytdlp.stderr.on('data', d => note('yt-dlp', d));
  ffmpeg.stderr.on('data', d => note('ffmpeg', d));
  ytdlp.on('close', code => {
    if (code !== 0 && code !== null) console.debug('[yt-dlp] exit', code);
    try { ffmpeg.stdin.end(); } catch {}
  });

  return { stream: ffmpeg.stdout, proc: ffmpeg, kill: () => { silentKill(ytdlp, killYtdlp); silentKill(ffmpeg); } };
}

/**
 * Stream PCM de una pista. Primero intenta que ffmpeg abra la URL directa (de la
 * caché o pidiéndola a yt-dlp); si no hay URL o ffmpeg no consigue audio, prueba
 * una vez con el método clásico yt-dlp → ffmpeg. El stream se devuelve al
 * momento y el audio llega cuando esté listo (el reproductor espera en Buffering).
 *
 * Los mensajes de yt-dlp/ffmpeg van al nivel debug; si la pista no se puede
 * reproducir, getError() devuelve los detalles para resumirlos en una línea.
 */
function createTrackStream(url, opts = {}, { cache = streamUrls, direct = config.audio.directUrl } = {}) {
  const out = new PassThrough();
  out.on('error', () => {});
  let killed  = false;
  let attempt = null;
  let raw     = '';   // stderr de yt-dlp/ffmpeg (para el motivo del fallo)
  let fatal   = '';   // solo si no salió nada de audio

  const note = (tag, text) => {
    if (killed) return; // al saltar o parar, los errores de tubería rota son normales
    const m = String(text ?? '').trim();
    if (!m) return;
    raw = `${raw}\n${m}`.slice(-4000);
    console.debug(`[${tag}]`, m);
  };

  /** Pasa el audio de un intento a `out`. Resuelve true si llegó a dar audio. */
  const run = a => new Promise(resolve => {
    attempt = a;
    let got = false;
    let done = false;
    let timer = null;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (!got) a.stream.unpipe(out);
      resolve(got);
    };
    if (a.openTimeoutMs) {
      timer = setTimeout(() => {
        if (got) return;
        note('ffmpeg', `sin audio tras ${a.openTimeoutMs / 1000} s`);
        a.kill();
        finish();
      }, a.openTimeoutMs);
    }
    a.stream.once('data', () => { got = true; clearTimeout(timer); });
    a.stream.pipe(out, { end: false });
    a.proc.once('error', finish);
    a.proc.once('close', finish);
  });

  const end = () => { if (!killed) out.end(); };

  (async () => {
    let input = null;
    let permanent = false;
    if (direct && cache) {
      const t0 = Date.now();
      try {
        input = await cache.resolve(url);
        console.debug(`[Stream] URL directa lista en ${Date.now() - t0} ms`);
      } catch (err) {
        note('yt-dlp', err.message);
        permanent = isPermanentError(err.message);
      }
    }
    if (killed) return;
    if (input) {
      // URL recién pedida: YouTube puede no servirla hasta dentro de unos segundos (403 antes).
      const wait = waitMsFor(input);
      if (wait > 0) {
        console.debug(`[Stream] La URL estará disponible en ${wait} ms; espero`);
        await new Promise(r => setTimeout(r, wait));
        if (killed) return;
      }
      if (await run(spawnDirect(input, opts, note)) || killed) return end();
      cache.invalidate(url);
      console.debug('[Stream] ffmpeg no pudo abrir la URL directa; pruebo con yt-dlp → ffmpeg');
    }
    // Un vídeo privado o eliminado tampoco va a sonar por la tubería.
    if (!permanent) {
      if (await run(spawnPipe(url, opts, note)) || killed) return end();
    }
    fatal = raw.trim() || 'sin audio';
    end();
  })().catch(err => {
    note('stream', err.message);
    fatal = raw.trim() || err.message;
    end();
  });

  return {
    stream: out,
    kill: () => {
      killed = true;
      attempt?.kill();
      out.destroy();
    },
    getError: () => fatal,
  };
}

// ── Friendly error messages ───────────────────────────────────────────────────

function friendlyError(rawErr) {
  if (rawErr.includes('Sign in to confirm your age'))
    return 'That video is age-restricted, Yo can\'t play it~ 🥺 Skipping!';
  if (rawErr.includes('Private video'))
    return 'That video is private~ 🔒 Even an oni can\'t get in. Skipping!';
  if (/video (is )?unavailable/i.test(rawErr))
    return 'That video is unavailable~ docchi docchi? 🌍 Skipping!';
  if (rawErr.includes('This live event will begin'))
    return 'That live stream hasn\'t started yet~ ⏰ Skipping!';
  if (rawErr.includes('yt-dlp not found'))
    return 'Gomen~! yt-dlp no está instalado en el servidor, no puedo reproducir nada 🥺';
  if (rawErr.includes('is not a valid URL'))
    return 'Hmm~! That doesn\'t look like a valid URL~ 🤔 Skipping!';
  return `Gomen~! I couldn\'t play that track 🥺 \`${rawErr.slice(0, 100)}\``;
}

// ── MusicQueue ────────────────────────────────────────────────────────────────

const IDLE_TIMEOUT_MS   = config.idleTimeoutMs;
const MIN_PLAY_MS       = 2000; // una pista que dura menos que esto se considera fallida
const MAX_FAIL_STREAK   = 3;    // tras N fallos seguidos se para la cola
const REPORT_QUEUE_SIZE = 50;   // pistas que se envían al launcher en [AYAME:QUEUE]

class MusicQueue extends EventEmitter {
  constructor(textChannel, onDestroy) {
    super();
    this.textChannel    = textChannel;
    this.onDestroy      = onDestroy ?? (() => {});
    this.connection     = null;
    this.player         = createAudioPlayer();
    this.tracks         = [];
    this.current        = null;
    this.looping        = false;
    this.loopQueue      = false; // al acabar, la pista vuelve al final de la cola
    this.played         = [];    // pistas ya sonadas, para ⏮ (las últimas 20)
    this._backRequested = false;
    this._sleepTimer    = null;
    this.sleepAt        = null;  // ms unix en que se para la música (!sleep)
    this.stay247        = false; // no se va del canal aunque no suene nada
    this.sponsorBlock   = true;  // ajuste del servidor (además de SPONSORBLOCK en .env)
    this._sbTimer       = null;  // vigilante de SponsorBlock de la pista actual
    // Suena audio de verdad: YouTube está dejando reproducir.
    this.player.on(AudioPlayerStatus.Playing, (oldState) => {
      if (oldState.status !== AudioPlayerStatus.Paused && this.current && isYouTube(this.current.url)) youtubeHealth.ok();
    });
    this._killStream    = null;
    this._getError      = null; // detalles del fallo del stream actual ('' si va bien)
    this._failureLogged = false; // la línea "[Music] No se pudo reproducir" ya salió
    this._resource      = null;
    this._idleTimer     = null;
    this._skipRequested = false;
    this._errorReported = false;
    this._failStreak    = 0;
    this._destroyed     = false;
    this.volume         = 100;  // % (0-200), se aplica en ffmpeg
    this._offsetMs      = 0;    // dónde empezó el stream actual (seek)
    this.skipVotes      = new Set();
    this._restartSeq    = 0;    // invalida reinicios viejos (seek tras seek)
    this._pending       = null; // reinicio preparado mientras está en pausa
    this.filter         = null; // nombre del filtro de audio (filters.js)
    this.autoplay       = false;
    this.history        = [];   // URLs recientes, para que el autoplay no repita
    this._startAtSec    = 0;    // la siguiente pista empieza aquí (cola recuperada)

    this.player.on(AudioPlayerStatus.Idle,    () => this._onIdle());
    this.player.on(AudioPlayerStatus.Playing, () => {
      this._clearIdleTimer();
      this._prefetchNext(); // ya suena: se prepara la URL de la siguiente
    });
    // Tras un 'error' el reproductor pasa solo a Idle, y _onIdle avanza la cola.
    // Por eso aquí NO se llama a _playNext (antes se saltaban dos canciones).
    this.player.on('error', err => {
      const raw = this._getError?.() || err.message;
      console.debug('[Player Error]', err.message);
      this._logFailure(raw);
      this._errorReported = true;
      this._send(friendlyError(raw));
    });
  }

  get guildId() {
    return this.textChannel?.guildId ?? this.textChannel?.guild?.id ?? null;
  }

  /** Resumen serializable para el launcher (API /status). */
  snapshot() {
    const pick = t => t && (({ title, url, duration, durationSec, thumbnail, requester }) => ({ title, url, duration, durationSec, thumbnail, requester }))(t);
    return {
      guildId:        this.guildId,
      voiceChannelId: this.voiceChannelId,
      current:        pick(this.current),
      paused:         this.isPaused(),
      sleepAt:        this.sleepAt,
      stay247:        this.stay247,
      looping:        this.looping,
      loopQueue:      this.loopQueue,
      volume:         this.volume,
      filter:         this.filter,
      autoplay:       this.autoplay,
      positionSec:    Math.floor(this.positionSec),
      total:          this.tracks.length,
      tracks:         this.tracks.slice(0, REPORT_QUEUE_SIZE).map(pick),
    };
  }

  _reportIdle() {
    console.log('[AYAME:IDLE]');
    bus.emit('idle', { guildId: this.guildId });
  }

  _send(content) {
    return this.textChannel.send(content).catch(err => console.error('[Queue send]', err.message));
  }

  async connect(voiceChannel) {
    this.connection = joinVoiceChannel({
      channelId:      voiceChannel.id,
      guildId:        voiceChannel.guild.id,
      adapterCreator: voiceChannel.guild.voiceAdapterCreator,
      selfDeaf:       true,
    });

    this.connection.on(VoiceConnectionStatus.Destroyed, () => {
      console.log('[Queue] Destroyed.');
      this._destroyed = true;
      this._clearIdleTimer();
      this._stopCurrentStream();
      this._reportIdle();
      this.onDestroy(this);
    });

    try {
      await entersState(this.connection, VoiceConnectionStatus.Ready, 30_000);
    } catch (err) {
      // Sin esto la conexión a medio abrir se quedaba viva y la cola rota en el mapa.
      this.destroy();
      throw err;
    }
    this.connection.subscribe(this.player);

    this.connection.on(VoiceConnectionStatus.Disconnected, async () => {
      try {
        await Promise.race([
          entersState(this.connection, VoiceConnectionStatus.Signalling, 5_000),
          entersState(this.connection, VoiceConnectionStatus.Connecting,  5_000),
        ]);
      } catch { this.destroy(); }
    });
  }

  get voiceChannelId() {
    return this.connection?.joinConfig?.channelId ?? null;
  }

  async enqueueMany(tracks) {
    this.tracks.push(...tracks);
    this._reportQueue();
    if (this.player.state.status === AudioPlayerStatus.Idle) {
      await this._playNext();
    }
  }

  async enqueue(track) {
    this.tracks.push(track);
    this._reportQueue();
    if (this.player.state.status === AudioPlayerStatus.Idle) {
      await this._playNext();
    }
  }

  shuffle(shuffleFn) {
    shuffleFn(this.tracks);
    this._reportQueue();
  }

  _onIdle() {
    if (this._destroyed) return;

    // Detecta pistas que terminan casi al instante (yt-dlp/ffmpeg fallaron).
    const played = (this._resource?.playbackDuration ?? 0) + this._offsetMs;
    const raw = this._getError?.() || '';
    if (this.current && (played < MIN_PLAY_MS || raw) && !this._skipRequested) {
      this._logFailure(raw);
      if (isYouTube(this.current.url) && isYoutubeBlock(raw)) youtubeHealth.blocked(failureReason(raw));
      if (this._recover(this.current, raw)) return; // se reintenta o va por SoundCloud
      this._failStreak++;
      if (!this._errorReported && raw) this._send(friendlyError(raw));
    } else {
      this._failStreak = 0;
      if (this.current && !this._skipRequested && isYouTube(this.current.url)) youtubeHealth.ok();
    }

    if (this._failStreak >= MAX_FAIL_STREAK) {
      console.error(`[Queue] ${this._failStreak} pistas fallidas seguidas; paro la cola.`);
      this._send('Gomen~! Varias canciones seguidas han fallado, paro la cola 🥺 Revisa yt-dlp/ffmpeg en el servidor.');
      this.stop();
      return;
    }

    if (!this.tracks.length && !this.looping && this.autoplay && this.current && !this._skipRequested) {
      this._autoplayNext(this.current);
      return;
    }

    this._playNext();

    // El temporizador de inactividad se arma DESPUÉS de intentar la siguiente
    // pista (antes _playNext lo cancelaba nada más crearlo y nunca saltaba).
    if (!this.current) this._armIdleTimer();
  }

  /**
   * Una pista no sonó. Si fue un bloqueo de YouTube, se actualiza yt-dlp y se
   * reintenta una vez; si aun así no va (o fue otro fallo), se busca la misma
   * canción en SoundCloud. Devuelve true si se encargó (luego sigue la cola).
   */
  _recover(track, raw) {
    if (!isYouTube(track.url) || track._scFallback) return false;
    const tryRepair = !track._ytRetried && isYoutubeBlock(raw) && typeof MusicQueue.hooks.repair === 'function';
    const tryCloud = config.ytdlp.soundcloudFallback && !track._scTried;
    if (!tryRepair && !tryCloud) return false;

    this.current = null;
    const resume = next => {
      if (this._destroyed) return;
      if (next) this.tracks.unshift(next);
      if (this.player.state.status === AudioPlayerStatus.Idle) {
        this._playNext();
        if (!this.current) this._armIdleTimer();
      }
    };

    if (tryRepair) {
      this._send('🔧 YouTube changed something... Yo is updating yt-dlp, one moment~');
      Promise.resolve(MusicQueue.hooks.repair(raw)).catch(() => false).then(updated => {
        if (updated) {
          this._send('✨ Updated~! Trying that song again.');
          resume({ ...track, _ytRetried: true });
        } else {
          // Sin versión nueva: directamente a SoundCloud.
          this._cloudFallback({ ...track, _ytRetried: true }).then(resume);
        }
      });
      return true;
    }
    this._cloudFallback(track).then(resume);
    return true;
  }

  /** La misma canción desde SoundCloud, o null. */
  async _cloudFallback(track) {
    if (!config.ytdlp.soundcloudFallback) return null;
    try {
      // Las canciones de SoundCloud Go+ solo dan 30 s de prueba (/preview/): se saltan.
      let sc = null;
      for (const cand of (await searchSoundCloud(track.title)).slice(0, 3)) {
        const input = await streamUrls.resolve(cand.url).catch(() => null);
        if (input?.url && !/\/preview\//i.test(input.url)) { sc = cand; break; }
      }
      if (!sc) return null;
      console.log(`[Music] Plan B: "${track.title}" desde SoundCloud → ${sc.title}`);
      this._send(`☁️ YouTube didn't cooperate, so Yo found it on SoundCloud: **${sc.title}**`);
      return { ...sc, requester: track.requester, requesterId: track.requesterId, _scFallback: true, _scTried: true };
    } catch (err) {
      console.debug('[Music] Plan B sin suerte:', err.message);
      return null;
    }
  }

  /** Cola vacía con autoplay: busca una canción parecida y la pone. */
  async _autoplayNext(seed) {
    let track = null;
    try {
      track = await resolveRelated(seed, this.history);
    } catch (err) {
      console.error('[Autoplay]', err.message);
    }
    // Mientras se buscaba pudo pasar de todo (otro !play, stop...).
    if (this._destroyed || this.current !== seed || this.player.state.status !== AudioPlayerStatus.Idle) return;
    if (track) {
      track.requester = 'Autoplay 📻';
      this.tracks.push(track);
      console.log('[Autoplay]', track.title);
    }
    this._playNext();
    if (!this.current) this._armIdleTimer();
  }

  /** Cambia el filtro de audio (null = sin filtro) y reabre donde iba. */
  setFilter(name) {
    const position = this.positionSec; // con la velocidad del filtro anterior
    this.filter = getFilter(name) ? name : null;
    if (this.current) this.restartAt(position);
    return this.filter;
  }

  /** Estado completo para guardarlo y recuperarlo tras un reinicio. */
  persistState() {
    const strip = t => t && (({ title, url, duration, durationSec, thumbnail, requester, requesterId }) =>
      ({ title, url, duration, durationSec, thumbnail, requester, requesterId }))(t);
    return {
      guildId:        this.guildId,
      voiceChannelId: this.voiceChannelId,
      textChannelId:  this.textChannel?.id ?? null,
      current:        strip(this.current),
      positionSec:    Math.floor(this.positionSec),
      tracks:         this.tracks.map(strip),
      volume:         this.volume,
      looping:        this.looping,
      loopQueue:      this.loopQueue,
      filter:         this.filter,
      savedAt:        new Date().toISOString(),
    };
  }

  /** Arranca una cola recuperada: la pista actual empieza donde se quedó. */
  async restore(state) {
    this.volume  = state.volume ?? this.volume;
    this.looping = !!state.looping;
    this.loopQueue = !!state.loopQueue;
    this.filter  = getFilter(state.filter) ? state.filter : null;
    const list = [state.current, ...(state.tracks ?? [])].filter(Boolean);
    if (!list.length) return false;
    this._startAtSec = state.current ? Math.max(0, (state.positionSec ?? 0) - 2) : 0;
    await this.enqueueMany(list);
    return true;
  }

  _armIdleTimer() {
    this._clearIdleTimer();
    if (this.stay247) return; // modo 24/7: se queda en el canal
    this._idleTimer = setTimeout(() => {
      if (this.player.state.status === AudioPlayerStatus.Idle) {
        this._send(reply('idleLeave'));
        this.destroy();
      }
    }, IDLE_TIMEOUT_MS);
  }

  _clearIdleTimer() {
    if (this._idleTimer) { clearTimeout(this._idleTimer); this._idleTimer = null; }
  }

  async _playNext() {
    this._clearIdleTimer();
    this._stopCurrentStream(); // nunca dejar procesos yt-dlp/ffmpeg huérfanos

    this._clearSponsorTimer();
    // Con loop se repite la pista actual, salvo que se haya pedido saltarla.
    if (this.looping && this.current && !this._skipRequested && !this._backRequested) {
      this.tracks.unshift(this.current);
    } else if (this.current && !this._backRequested) {
      this.played = [...this.played, this.current].slice(-20);
      if (this.loopQueue) this.tracks.push(this.current);
    }
    this._backRequested = false;
    this._skipRequested = false;
    this._errorReported = false;
    this._failureLogged = false;

    if (this.tracks.length === 0) {
      this.current = null;
      this._resource = null;
      this._reportIdle();
      return;
    }

    this.current = this.tracks.shift();

    try {
      console.log('[Stream]', this.current.title);
      const startAt = this._startAtSec;
      this._startAtSec = 0;
      this._offsetMs = startAt * 1000;
      this.skipVotes.clear();
      this.history = [...this.history.filter(u => u !== this.current.url), this.current.url].slice(-50);
      const { stream, kill, getError } = createTrackStream(this.current.url, { seekSec: startAt, filter: this.filter });
      this._killStream = kill;
      this._getError   = getError;
      this._resource   = makeResource(stream, this.volume);
      this.player.play(this._resource);
      this._reportTrack();
      this.emit('trackStart', this.current);
      this._watchSponsorSegments(this.current);
    } catch (err) {
      console.error('[Stream Error]', err.message);
      this._send(friendlyError(err.message));
      this._failStreak++;
      if (this._failStreak >= MAX_FAIL_STREAK) { this.stop(); return; }
      this._playNext();
    }
  }

  /** ⏮ Vuelve a la pista anterior. La actual pasa a ser la siguiente. */
  back() {
    const prev = this.played.pop();
    if (!prev) return null;
    if (this.current) this.tracks.unshift(this.current);
    this.tracks.unshift(prev);
    this._backRequested = true;
    this._skipRequested = true; // que no cuente como fallo
    this._stopCurrentStream();
    if (this.player.state.status === AudioPlayerStatus.Idle) this._playNext();
    else this.player.stop(true);
    return prev;
  }

  /** Para la música dentro de `ms` (null = quitar el temporizador). */
  setSleep(ms) {
    if (this._sleepTimer) { clearTimeout(this._sleepTimer); this._sleepTimer = null; }
    this.sleepAt = null;
    if (!ms) return null;
    this.sleepAt = Date.now() + ms;
    this._sleepTimer = setTimeout(() => {
      this._sleepTimer = null;
      this.sleepAt = null;
      if (this._destroyed) return;
      this._send('😴 Oyasumi~! Time\'s up, I\'m stopping the music. Sweet dreams 🌙');
      this.emit('sleep');
      this.stop();
    }, ms);
    this._sleepTimer.unref?.();
    return this.sleepAt;
  }

  /** SponsorBlock: salta las partes sin música (intros, diálogos) del vídeo. */
  async _watchSponsorSegments(track) {
    if (!config.audio.sponsorBlock || !this.sponsorBlock) return;
    const segments = await sponsorBlock.segments(track.url).catch(() => []);
    if (!segments.length || this.current !== track || this._destroyed) return;
    const pending = segments.map(s => [...s]);
    this._clearSponsorTimer();
    this._sbTimer = setInterval(() => {
      if (this.current !== track || this._destroyed) return this._clearSponsorTimer();
      if (!this.isPlaying() || this._pending) return;
      const pos = this.positionSec;
      const seg = pending.find(([a, b]) => pos >= a - 0.5 && pos < b - 1.5);
      if (!seg) return;
      pending.splice(pending.indexOf(seg), 1);
      const [, end] = seg;
      if (track.durationSec && end >= track.durationSec - 2) { // la parte final: a la siguiente
        console.log(`[SponsorBlock] Final sin música, siguiente: ${track.title}`);
        this.skip();
        return;
      }
      console.log(`[SponsorBlock] Salto ${Math.round(pos)}s → ${Math.round(end)}s: ${track.title}`);
      this.restartAt(end);
    }, 1000);
    this._sbTimer.unref?.();
  }

  _clearSponsorTimer() {
    if (this._sbTimer) { clearInterval(this._sbTimer); this._sbTimer = null; }
  }

  /** Una sola línea en el log cuando una pista no se puede reproducir. */
  _logFailure(raw) {
    if (this._failureLogged || !this.current) return;
    this._failureLogged = true;
    console.error(`[Music] No se pudo reproducir "${this.current.title}": ${failureReason(raw)}`);
  }

  /** Prepara en segundo plano la URL directa de la siguiente pista. */
  _prefetchNext() {
    if (this._destroyed || !config.audio.directUrl) return;
    if (!this.isPlaying() && !this.isPaused()) return; // la actual aún está arrancando
    const next = this.tracks[0] ?? (this.looping || this.loopQueue ? this.current : null);
    if (next?.url) {
      streamUrls.prefetch(next.url);
      if (config.audio.sponsorBlock && this.sponsorBlock) sponsorBlock.segments(next.url).catch(() => {});
    }
  }

  /** Segundos reproducidos de la pista actual. */
  get positionSec() {
    if (!this.current) return 0;
    if (this._pending) return this._pending.offsetMs / 1000;
    const speed = getFilter(this.filter)?.speed ?? 1;
    return (this._offsetMs + (this._resource?.playbackDuration ?? 0) * speed) / 1000;
  }

  /**
   * Vuelve a abrir la pista actual desde `seconds` (seek, replay).
   * La canción sigue sonando hasta que el audio nuevo está listo y entonces se
   * cambia, sin silencio. En pausa, el cambio se hace al reanudar.
   * @returns {boolean} false si no hay nada sonando
   */
  restartAt(seconds) {
    if (!this.current || this._destroyed) return false;
    const seq = ++this._restartSeq;
    const track = this.current;
    const seekSec = Math.max(0, Math.floor(seconds));
    const { stream, kill, getError } = createTrackStream(track.url, { seekSec, filter: this.filter });
    const next = { resource: makeResource(stream, this.volume), kill, getError, offsetMs: seekSec * 1000 };
    console.log(`[Queue] Preparando ${seekSec}s: ${track.title}`);

    waitForAudio(next.resource).then(ready => {
      const stale = seq !== this._restartSeq || this.current !== track || this._destroyed;
      if (!ready || stale) {
        next.kill();
        if (!ready && !stale) {
          console.error(`[Queue] El nuevo punto no arrancó: ${failureReason(getError())}`);
          this._send('Gomen~! I couldn\'t jump there, the song keeps playing from where it was~ 🥺');
        }
        return;
      }
      if (this.isPaused()) {
        this._pending?.kill();
        this._pending = next;
      } else {
        this._switchTo(next);
      }
    });
    return true;
  }

  _switchTo(next) {
    const oldKill = this._killStream;
    this._killStream    = next.kill;
    this._getError      = next.getError;
    this._offsetMs      = next.offsetMs;
    this._resource      = next.resource;
    this._errorReported = false;
    this._failureLogged = false;
    this.player.play(next.resource);
    oldKill?.();
    console.log(`[Queue] Reinicio en ${next.offsetMs / 1000}s: ${this.current?.title}`);
  }

  /** Cambia el volumen (0-200 %) al instante, sin reabrir la canción. */
  setVolume(percent) {
    this.volume = Math.max(0, Math.min(200, Math.round(percent)));
    this._resource?.volume?.setVolume(this.volume / 100);
    this._pending?.resource.volume?.setVolume(this.volume / 100);
    return this.volume;
  }

  /** Quita la pista en la posición `index` (1 = la siguiente). */
  remove(index) {
    if (index < 1 || index > this.tracks.length) return null;
    const [track] = this.tracks.splice(index - 1, 1);
    this._reportQueue();
    return track;
  }

  /** Mueve una pista de `from` a `to` (posiciones desde 1). */
  move(from, to) {
    const n = this.tracks.length;
    if (from < 1 || from > n || to < 1 || to > n) return null;
    const [track] = this.tracks.splice(from - 1, 1);
    this.tracks.splice(to - 1, 0, track);
    this._reportQueue();
    return track;
  }

  /** Vacía la cola sin tocar la canción actual. Devuelve cuántas quitó. */
  clear() {
    const count = this.tracks.length;
    this.tracks = [];
    this._reportQueue();
    return count;
  }

  _stopCurrentStream() {
    this._restartSeq++;
    if (this._pending) { this._pending.kill(); this._pending = null; }
    if (this._killStream) { this._killStream(); this._killStream = null; }
  }

  // ── Líneas estructuradas para el launcher ─────────────────────────────────
  _reportTrack() {
    const { title, url, duration, thumbnail, requester } = this.current;
    const data = { title, url, duration, thumbnail, requester };
    console.log(`[AYAME:TRACK] ${JSON.stringify(data)}`);
    bus.emit('track', { guildId: this.guildId, ...data });
    this._reportQueue();
  }

  _reportQueue() {
    this._prefetchNext(); // la siguiente pista pudo cambiar
    const tracks = this.tracks.slice(0, REPORT_QUEUE_SIZE)
      .map(({ title, url, duration, thumbnail, requester }) => ({ title, url, duration, thumbnail, requester }));
    console.log(`[AYAME:QUEUE] ${JSON.stringify({ total: this.tracks.length, tracks })}`);
    bus.emit('queue', { guildId: this.guildId, total: this.tracks.length, tracks });
  }

  skip() {
    this._skipRequested = true;
    console.log('[AYAME:SKIP]');
    bus.emit('skip', { guildId: this.guildId });
    this._stopCurrentStream();
    this.player.stop(true);
  }

  pause() {
    const ok = this.player.pause();
    if (ok) bus.emit('state', { guildId: this.guildId, paused: true });
    return ok;
  }

  resume() {
    if (this._pending && this.isPaused()) {
      const next = this._pending;
      this._pending = null;
      this._switchTo(next);
      bus.emit('state', { guildId: this.guildId, paused: false });
      return true;
    }
    const ok = this.player.unpause();
    if (ok) bus.emit('state', { guildId: this.guildId, paused: false });
    return ok;
  }

  stop() {
    this._clearIdleTimer();
    this.setSleep(null);
    this._clearSponsorTimer();
    this.looping = false;
    this.loopQueue = false;
    this.tracks  = [];
    this.current = null;
    this._stopCurrentStream();
    this._destroyed = true; // evita que el Idle de player.stop() intente avanzar
    this.player.stop(true);
    this.destroy();
  }

  destroy() {
    this._clearIdleTimer();
    this.setSleep(null);
    this._clearSponsorTimer();
    this._stopCurrentStream();
    try {
      if (this.connection && this.connection.state.status !== VoiceConnectionStatus.Destroyed) {
        this.connection.destroy();
      }
    } catch {}
  }

  isPlaying() { return this.player.state.status === AudioPlayerStatus.Playing; }
  isPaused()  { return this.player.state.status === AudioPlayerStatus.Paused; }
}

/** Ganchos que pone index.js: repair() actualiza yt-dlp tras un bloqueo. */
MusicQueue.hooks = { repair: null };

module.exports = MusicQueue;
module.exports.ffmpegArgs = ffmpegArgs;
module.exports.headerLines = headerLines;
module.exports.createTrackStream = createTrackStream;
module.exports.friendlyError = friendlyError;
/** Empieza a buscar la URL directa de una pista antes de encolarla. */
module.exports.prefetchStreamUrl = url => { if (config.audio.directUrl && url) streamUrls.prefetch(url); };
