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
const path = require('path');
const fs = require('fs');

// ── yt-dlp binary ─────────────────────────────────────────────────────────────

const binaryName = process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp';
const binaryPath = [
  path.join(process.cwd(), binaryName),
  path.join(__dirname, '..', binaryName),
].find(p => fs.existsSync(p));

if (!binaryPath) console.error('[yt-dlp] ❌ Binary not found!');
else console.log('[yt-dlp] ✅ Found binary at:', binaryPath);

// ── Helpers ───────────────────────────────────────────────────────────────────

const EPIPE_SUPPRESS = err => { if (err.code !== 'EPIPE') console.error('[pipe]', err.message); };

function silentKill(proc) {
  if (!proc || proc.killed) return;
  try { proc.stdout?.destroy(); proc.stdin?.destroy(); proc.kill('SIGKILL'); } catch {}
}

function createYtdlpStream(url) {
  const ytdlp = spawn(binaryPath, [url, '-f', 'bestaudio', '--no-playlist', '--quiet', '-o', '-']);
  const ffmpeg = spawn('ffmpeg', [
    '-i', 'pipe:0', '-vn',
    '-acodec', 'libopus', '-f', 'webm',
    '-ar', '48000', '-ac', '2', '-b:a', '128k',
    '-loglevel', 'error', 'pipe:1',
  ]);

  ytdlp.stdout.on('error', EPIPE_SUPPRESS);
  ffmpeg.stdin.on('error', EPIPE_SUPPRESS);
  ffmpeg.stdout.on('error', EPIPE_SUPPRESS);
  ytdlp.on('error', EPIPE_SUPPRESS);
  ffmpeg.on('error', EPIPE_SUPPRESS);

  ytdlp.stdout.pipe(ffmpeg.stdin);

  // Collect stderr to detect age-restriction or unavailability
  let ytdlpErr = '';
  ytdlp.stderr.on('data', d => {
    const m = d.toString().trim();
    if (m) { ytdlpErr += m; console.error('[yt-dlp]', m); }
  });
  ffmpeg.stderr.on('data', d => { const m = d.toString().trim(); if (m) console.error('[ffmpeg]', m); });

  ytdlp.on('close', code => {
    if (code !== 0 && code !== null) console.error('[yt-dlp] exit', code);
    try { ffmpeg.stdin.end(); } catch {}
  });

  return {
    stream: ffmpeg.stdout,
    type: StreamType.Arbitrary,
    kill: () => { silentKill(ytdlp); silentKill(ffmpeg); },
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
  if (rawErr.includes('is not a valid URL'))
    return 'Hmm~! That doesn\'t look like a valid URL~ 🤔 Skipping!';
  return `Gomen~! I couldn\'t play that track 🥺 \`${rawErr.slice(0, 100)}\``;
}

// ── MusicQueue ────────────────────────────────────────────────────────────────

const IDLE_TIMEOUT_MS = 3 * 60 * 1000;

class MusicQueue extends EventEmitter {
  constructor(textChannel, onDestroy) {
    super();
    this.textChannel  = textChannel;
    this.onDestroy    = onDestroy ?? (() => {});
    this.connection   = null;
    this.player       = createAudioPlayer();
    this.tracks       = [];
    this.current      = null;
    this.looping      = false;
    this._killStream  = null;
    this._getError    = null; // getter for yt-dlp stderr
    this._idleTimer   = null;
    this._personality = require('./personality');

    this.player.on(AudioPlayerStatus.Idle,    () => this._onIdle());
    this.player.on(AudioPlayerStatus.Playing, () => this._clearIdleTimer());
    this.player.on('error', err => {
      const raw = this._getError?.() ?? err.message;
      console.error('[Player Error]', err.message);
      this.textChannel.send(friendlyError(raw));
      this._playNext();
    });
  }

  async connect(voiceChannel) {
    this.connection = joinVoiceChannel({
      channelId:      voiceChannel.id,
      guildId:        voiceChannel.guild.id,
      adapterCreator: voiceChannel.guild.voiceAdapterCreator,
      selfDeaf:       true,
    });

    await entersState(this.connection, VoiceConnectionStatus.Ready, 30_000);
    this.connection.subscribe(this.player);

    this.connection.on(VoiceConnectionStatus.Disconnected, async () => {
      try {
        await Promise.race([
          entersState(this.connection, VoiceConnectionStatus.Signalling, 5_000),
          entersState(this.connection, VoiceConnectionStatus.Connecting,  5_000),
        ]);
      } catch { this.destroy(); }
    });

    this.connection.on(VoiceConnectionStatus.Destroyed, () => {
      console.log('[Queue] Destroyed.');
      this._clearIdleTimer();
      this.onDestroy();
    });
  }

  async enqueueMany(tracks) {
    this.tracks.push(...tracks);
    if (this.player.state.status === AudioPlayerStatus.Idle) {
      await this._playNext();
    }
  }

  async enqueue(track) {
    this.tracks.push(track);
    if (this.player.state.status === AudioPlayerStatus.Idle) {
      await this._playNext();
    }
  }

  _onIdle() {
    this._idleTimer = setTimeout(() => {
      if (this.player.state.status === AudioPlayerStatus.Idle) {
        this.textChannel.send('Mou~... nobody is listening... I\'ll see you later~! 🌸👋');
        this.destroy();
      }
    }, IDLE_TIMEOUT_MS);
    this._playNext();
  }

  _clearIdleTimer() {
    if (this._idleTimer) { clearTimeout(this._idleTimer); this._idleTimer = null; }
  }

  async _playNext() {
    this._clearIdleTimer();

    if (this.looping && this.current) this.tracks.unshift(this.current);

    if (this.tracks.length === 0) {
      this.current = null;
      return;
    }

    this.current = this.tracks.shift();

    try {
      console.log('[Stream]', this.current.title);
      const { stream, type, kill, getYtdlpError } = createYtdlpStream(this.current.url);
      this._killStream = kill;
      this._getError   = getYtdlpError; // expose so player error handler can read it
      const resource = createAudioResource(stream, { inputType: type, inlineVolume: false });
      this.player.play(resource);
      this.emit('trackStart', this.current);
    } catch (err) {
      console.error('[Stream Error]', err.message);
      this.textChannel.send(friendlyError(err.message));
      this._playNext();
    }
  }

  _stopCurrentStream() {
    if (this._killStream) { this._killStream(); this._killStream = null; }
    this._getError = null;
  }

  skip()   { this._stopCurrentStream(); this.player.stop(true); }
  pause()  { this.player.pause(); }
  resume() { this.player.unpause(); }

  stop() {
    this._clearIdleTimer();
    this.looping = false;
    this.tracks  = [];
    this.current = null;
    this._stopCurrentStream();
    this.player.stop(true);
    this.destroy();
  }

  destroy() {
    this._clearIdleTimer();
    this._stopCurrentStream();
    try {
      if (this.connection?.state.status !== VoiceConnectionStatus.Destroyed) {
        this.connection?.destroy();
      }
    } catch {}
  }

  isPlaying() { return this.player.state.status === AudioPlayerStatus.Playing; }
  isPaused()  { return this.player.state.status === AudioPlayerStatus.Paused; }
}

module.exports = MusicQueue;
