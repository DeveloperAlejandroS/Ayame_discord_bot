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
const { EventEmitter } = require('events');
const { YTDLP, YTDLP_BASE_ARGS, killYtdlp } = require('./ytdlp');
const { config } = require('./config');
const bus = require('./bus');
const { getFilter } = require('./filters');
const { resolveRelated } = require('./resolver');

// ── Helpers ───────────────────────────────────────────────────────────────────

const EPIPE_SUPPRESS = err => { if (err.code !== 'EPIPE') console.error('[pipe]', err.message); };

function silentKill(proc, kill = p => p.kill('SIGKILL')) {
  if (!proc || proc.killed) return;
  try { proc.stdout?.destroy(); proc.stdin?.destroy(); kill(proc); } catch {}
}

/**
 * Argumentos de ffmpeg. Sale PCM crudo: el volumen se aplica después, al
 * vuelo, sin reabrir la canción.
 * @param {{ seekSec?: number, filter?: string|null }} opts
 */
function ffmpegArgs({ seekSec = 0, filter = null } = {}) {
  const args = [];
  if (seekSec > 0) args.push('-ss', String(seekSec)); // con entrada por tubería, ffmpeg descarta hasta ahí
  args.push('-i', 'pipe:0', '-vn');
  const f = getFilter(filter);
  if (f) args.push('-af', f.af);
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

function createYtdlpStream(url, opts = {}) {
  const ytdlp = spawn(YTDLP, [...YTDLP_BASE_ARGS, '-f', 'bestaudio', '--no-playlist', '--quiet', '-o', '-', '--', url], { windowsHide: true });
  const ffmpeg = spawn('ffmpeg', ffmpegArgs(opts), { windowsHide: true });
  let killed = false; // al saltar o parar, los errores de tubería rota son normales

  ytdlp.stdout.on('error', EPIPE_SUPPRESS);
  ffmpeg.stdin.on('error', EPIPE_SUPPRESS);
  ffmpeg.stdout.on('error', EPIPE_SUPPRESS);
  ffmpeg.on('error', err => {
    console.error('[ffmpeg]', err.code === 'ENOENT' ? 'ffmpeg no está instalado' : err.message);
  });

  ytdlp.stdout.pipe(ffmpeg.stdin);

  // Collect stderr to detect age-restriction or unavailability
  let ytdlpErr = '';
  ytdlp.on('error', err => {
    ytdlpErr += err.code === 'ENOENT' ? 'yt-dlp not found' : err.message;
    console.error('[yt-dlp]', err.code === 'ENOENT' ? 'yt-dlp no está instalado' : err.message);
    try { ffmpeg.stdin.end(); } catch {}
  });
  ytdlp.stderr.on('data', d => {
    if (killed) return;
    const m = d.toString().trim();
    if (m) { ytdlpErr += m; console.error('[yt-dlp]', m); }
  });
  ffmpeg.stderr.on('data', d => { if (killed) return; const m = d.toString().trim(); if (m) console.error('[ffmpeg]', m); });

  ytdlp.on('close', code => {
    if (!killed && code !== 0 && code !== null) console.error('[yt-dlp] exit', code);
    try { ffmpeg.stdin.end(); } catch {}
  });

  return {
    stream: ffmpeg.stdout,
    kill: () => { killed = true; silentKill(ytdlp, killYtdlp); silentKill(ffmpeg); },
    getYtdlpError: () => ytdlpErr,
  };
}

// ── Friendly error messages ───────────────────────────────────────────────────

function friendlyError(rawErr) {
  if (rawErr.includes('Sign in to confirm your age'))
    return 'Mou~! That video is age-restricted and I can\'t play it~ 🥺 Skipping!';
  if (rawErr.includes('Private video'))
    return 'Kyaa~! That video is private, I can\'t access it~ 🔒 Skipping!';
  if (rawErr.includes('Video unavailable'))
    return 'Mou~! That video is unavailable in this region~ 🌍 Skipping!';
  if (rawErr.includes('This live event will begin'))
    return 'Uwaa~! That\'s a future live stream, it hasn\'t started yet~ ⏰ Skipping!';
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
    this._killStream    = null;
    this._getError      = null; // getter del stderr de yt-dlp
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
    this.player.on(AudioPlayerStatus.Playing, () => this._clearIdleTimer());
    // Tras un 'error' el reproductor pasa solo a Idle, y _onIdle avanza la cola.
    // Por eso aquí NO se llama a _playNext (antes se saltaban dos canciones).
    this.player.on('error', err => {
      const raw = this._getError?.() || err.message;
      console.error('[Player Error]', err.message);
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
      looping:        this.looping,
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
    if (this.current && played < MIN_PLAY_MS && !this._skipRequested) {
      this._failStreak++;
      if (!this._errorReported) {
        const raw = this._getError?.();
        if (raw) this._send(friendlyError(raw));
      }
    } else {
      this._failStreak = 0;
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
      filter:         this.filter,
      savedAt:        new Date().toISOString(),
    };
  }

  /** Arranca una cola recuperada: la pista actual empieza donde se quedó. */
  async restore(state) {
    this.volume  = state.volume ?? this.volume;
    this.looping = !!state.looping;
    this.filter  = getFilter(state.filter) ? state.filter : null;
    const list = [state.current, ...(state.tracks ?? [])].filter(Boolean);
    if (!list.length) return false;
    this._startAtSec = state.current ? Math.max(0, (state.positionSec ?? 0) - 2) : 0;
    await this.enqueueMany(list);
    return true;
  }

  _armIdleTimer() {
    this._clearIdleTimer();
    this._idleTimer = setTimeout(() => {
      if (this.player.state.status === AudioPlayerStatus.Idle) {
        this._send('Mou~... nobody is listening... I\'ll see you later~! 🌸👋');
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

    // Con loop se repite la pista actual, salvo que se haya pedido saltarla.
    if (this.looping && this.current && !this._skipRequested) this.tracks.unshift(this.current);
    this._skipRequested = false;
    this._errorReported = false;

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
      const { stream, kill, getYtdlpError } = createYtdlpStream(this.current.url, { seekSec: startAt, filter: this.filter });
      this._killStream = kill;
      this._getError   = getYtdlpError;
      this._resource   = makeResource(stream, this.volume);
      this.player.play(this._resource);
      this._reportTrack();
      this.emit('trackStart', this.current);
    } catch (err) {
      console.error('[Stream Error]', err.message);
      this._send(friendlyError(err.message));
      this._failStreak++;
      if (this._failStreak >= MAX_FAIL_STREAK) { this.stop(); return; }
      this._playNext();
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
    const { stream, kill, getYtdlpError } = createYtdlpStream(track.url, { seekSec, filter: this.filter });
    const next = { resource: makeResource(stream, this.volume), kill, getYtdlpError, offsetMs: seekSec * 1000 };
    console.log(`[Queue] Preparando ${seekSec}s: ${track.title}`);

    waitForAudio(next.resource).then(ready => {
      const stale = seq !== this._restartSeq || this.current !== track || this._destroyed;
      if (!ready || stale) {
        next.kill();
        if (!ready && !stale) {
          console.error('[Queue] El nuevo punto no arrancó:', getYtdlpError() || 'sin datos');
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
    this._getError      = next.getYtdlpError;
    this._offsetMs      = next.offsetMs;
    this._resource      = next.resource;
    this._errorReported = false;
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
    this.looping = false;
    this.tracks  = [];
    this.current = null;
    this._stopCurrentStream();
    this._destroyed = true; // evita que el Idle de player.stop() intente avanzar
    this.player.stop(true);
    this.destroy();
  }

  destroy() {
    this._clearIdleTimer();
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

module.exports = MusicQueue;
module.exports.ffmpegArgs = ffmpegArgs;
