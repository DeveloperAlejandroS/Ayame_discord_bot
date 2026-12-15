'use strict';

// Texto a voz para quien no tiene micro: Ayame lee en el canal de voz lo que
// escriben. Mientras habla, la música se pausa sola y luego sigue.
//
// Motores:
//   google  — la voz del traductor de Google (no necesita nada instalado; es un
//             servicio no oficial, así que si deja de ir se prueba el siguiente)
//   windows — las voces de Windows (System.Speech), sin internet
// TTS_ENGINE en .env elige el primero que se prueba (google por defecto).

const os = require('os');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const {
  createAudioPlayer, createAudioResource, StreamType, AudioPlayerStatus, NoSubscriberBehavior,
} = require('@discordjs/voice');

const MAX_CHARS = 300;     // por mensaje
const CHUNK = 190;         // Google acepta ~200 caracteres por petición
const MAX_PENDING = 10;    // mensajes en espera por servidor

/** Quita menciones, emojis personalizados y enlaces, que no se pueden leer bien. */
function cleanText(text, resolveMention = () => null) {
  return String(text ?? '')
    .replace(/<@!?(\d+)>/g, (_, id) => resolveMention(id) ?? 'alguien')
    .replace(/<#\d+>/g, 'un canal')
    .replace(/<@&\d+>/g, 'un rol')
    .replace(/<a?:(\w+):\d+>/g, '$1')
    .replace(/https?:\/\/\S+/g, 'un enlace')
    .replace(/```[\s\S]*?```/g, 'un bloque de código')
    .replace(/[*_~`|>]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_CHARS);
}

/** Corta el texto en trozos de como mucho `size` caracteres, sin partir palabras. */
function chunkText(text, size = CHUNK) {
  const out = [];
  let cur = '';
  for (const word of String(text).split(' ')) {
    if (word.length > size) { // palabra enorme: se corta a lo bruto
      if (cur) { out.push(cur); cur = ''; }
      for (let i = 0; i < word.length; i += size) out.push(word.slice(i, i + size));
      continue;
    }
    if ((cur ? `${cur} ${word}` : word).length > size) { out.push(cur); cur = word; } else cur = cur ? `${cur} ${word}` : word;
  }
  if (cur) out.push(cur);
  return out;
}

function googleUrl(text, lang = 'es') {
  return `https://translate.google.com/translate_tts?ie=UTF-8&client=tw-ob&tl=${encodeURIComponent(lang)}&q=${encodeURIComponent(text)}`;
}

/** ffmpeg que convierte una o varias entradas (URLs o archivos) en PCM para Discord. */
function pcmFromInputs(inputs) {
  const args = ['-nostdin', '-loglevel', 'error'];
  for (const i of inputs) args.push('-user_agent', 'Mozilla/5.0', '-i', i);
  if (inputs.length > 1) {
    args.push('-filter_complex', `${inputs.map((_, n) => `[${n}:a]`).join('')}concat=n=${inputs.length}:v=0:a=1[a]`, '-map', '[a]');
  }
  args.push('-f', 's16le', '-ar', '48000', '-ac', '2', 'pipe:1');
  return spawn('ffmpeg', args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
}

/** Voz de Windows → archivo WAV temporal. */
function windowsWav(text) {
  return new Promise((resolve, reject) => {
    if (process.platform !== 'win32') return reject(new Error('solo en Windows'));
    const file = path.join(os.tmpdir(), `ayame-tts-${Date.now()}-${Math.random().toString(36).slice(2)}.wav`);
    // El texto va por variable de entorno: nada de comillas que escapar.
    const ps = [
      'Add-Type -AssemblyName System.Speech;',
      '$s = New-Object System.Speech.Synthesis.SpeechSynthesizer;',
      '$v = $s.GetInstalledVoices() | Where-Object { $_.VoiceInfo.Culture.Name -like "es*" } | Select-Object -First 1;',
      'if ($v) { $s.SelectVoice($v.VoiceInfo.Name) };',
      '$s.SetOutputToWaveFile($env:AYAME_TTS_FILE);',
      '$s.Speak($env:AYAME_TTS_TEXT);',
      '$s.Dispose();',
    ].join(' ');
    const p = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
      windowsHide: true, env: { ...process.env, AYAME_TTS_TEXT: text, AYAME_TTS_FILE: file },
    });
    const timer = setTimeout(() => { p.kill(); reject(new Error('timeout')); }, 20_000);
    p.on('error', err => { clearTimeout(timer); reject(err); });
    p.on('close', code => {
      clearTimeout(timer);
      if (code === 0 && fs.existsSync(file)) resolve(file); else reject(new Error(`powershell exit ${code}`));
    });
  });
}

/** Lector por servidor: una cola de frases que suenan de una en una. */
class Speaker {
  /**
   * @param {() => import('./MusicQueue')} getQueue la cola de música del servidor (con conexión)
   * @param {{ engine?: string, lang?: string }} [opts]
   */
  constructor(getQueue, { engine = 'google', lang = 'es' } = {}) {
    this.getQueue = getQueue;
    this.engine = engine;
    this.lang = lang;
    this.pending = [];
    this.busy = false;
    this.player = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Play } });
  }

  say(text) {
    if (!text) return false;
    if (this.pending.length >= MAX_PENDING) return false;
    this.pending.push(text);
    if (!this.busy) this._next();
    return true;
  }

  async _next() {
    const text = this.pending.shift();
    const q = this.getQueue();
    if (!text || !q?.connection) { this.busy = false; return; }
    this.busy = true;
    const engines = this.engine === 'windows' ? ['windows', 'google'] : ['google', 'windows'];
    let spoke = false;
    for (const engine of engines) {
      try {
        await this._speak(engine, text, q);
        spoke = true;
        break;
      } catch (err) {
        console.debug(`[TTS] ${engine}:`, err.message);
      }
    }
    if (!spoke) console.error('[TTS] No pude leer el mensaje con ningún motor.');
    this._next();
  }

  async _speak(engine, text, q) {
    let tmp = null;
    let proc;
    if (engine === 'google') {
      proc = pcmFromInputs(chunkText(text).map(t => googleUrl(t, this.lang)));
    } else {
      tmp = await windowsWav(text);
      proc = pcmFromInputs([tmp]);
    }
    let err = '';
    proc.stderr.on('data', d => { err += d; });
    try {
      await new Promise((resolve, reject) => {
        const resource = createAudioResource(proc.stdout, { inputType: StreamType.Raw });
        let started = false;
        const done = () => {
          this.player.off(AudioPlayerStatus.Idle, done);
          clearTimeout(timer);
          q.connection?.subscribe(q.player); // vuelve la música
          if (started) resolve(); else reject(new Error(err.trim() || 'sin audio'));
        };
        const timer = setTimeout(() => { proc.kill(); }, 60_000);
        this.player.once(AudioPlayerStatus.Playing, () => { started = true; });
        this.player.on(AudioPlayerStatus.Idle, done);
        q.connection.subscribe(this.player); // la música se pausa sola
        this.player.play(resource);
      });
    } finally {
      if (proc.exitCode === null) proc.kill();
      if (tmp) fs.promises.unlink(tmp).catch(() => {});
    }
  }

  stop() {
    this.pending = [];
    this.player.stop(true);
  }
}

module.exports = { Speaker, cleanText, chunkText, googleUrl };
