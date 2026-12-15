'use strict';

// ¿Está YouTube dejando reproducir? Se apunta cada canción de YouTube que
// suena bien o que falla por un bloqueo. Con 2 bloqueos en 15 minutos y
// ninguna canción buena después, se considera que "YouTube está fallando"
// (lo enseña el launcher en Salud y el bot intenta arreglarlo).

const WINDOW_MS = 15 * 60 * 1000;

// Errores de yt-dlp que significan "YouTube cambió algo o nos bloquea"
// (no "este vídeo concreto no existe").
const BLOCK_PATTERNS = [
  /sign in to confirm you.?re not a bot/i,
  /HTTP Error 403/i,
  /\b403\b.*forbidden|forbidden.*\b403\b/i,
  /signature extraction failed|nsig|n challenge|n-challenge|js challenge/i,
  /unable to extract (player|initial|yt)/i,
  /requested format is not available/i,
  /po token|potoken/i,
  /precondition check failed/i,
  /this content isn.?t available, try again later/i,
];

function isYoutubeBlock(text) {
  return BLOCK_PATTERNS.some(re => re.test(String(text ?? '')));
}

class YoutubeHealth {
  constructor({ now = () => Date.now() } = {}) {
    this.now = now;
    this.blocks = [];        // instantes de los bloqueos recientes
    this.lastOkAt = null;
    this.lastError = null;
    this.lastRepair = null;  // { at, result }
  }

  ok() {
    this.lastOkAt = this.now();
    this.blocks = [];
  }

  blocked(reason) {
    const now = this.now();
    this.blocks = [...this.blocks.filter(t => now - t < WINDOW_MS), now];
    this.lastError = { at: now, reason: String(reason ?? '').slice(0, 200) };
  }

  repaired(result) {
    this.lastRepair = { at: this.now(), result };
  }

  /** Para /health: { status: 'ok'|'failing'|'unknown', ... } */
  snapshot() {
    const now = this.now();
    const recent = this.blocks.filter(t => now - t < WINDOW_MS);
    const failing = recent.length >= 2 && (!this.lastOkAt || this.lastOkAt < recent[0]);
    return {
      status: failing ? 'failing' : this.lastOkAt ? 'ok' : 'unknown',
      recentBlocks: recent.length,
      lastOkAt: this.lastOkAt ? new Date(this.lastOkAt).toISOString() : null,
      lastError: this.lastError ? { at: new Date(this.lastError.at).toISOString(), reason: this.lastError.reason } : null,
      lastRepair: this.lastRepair ? { at: new Date(this.lastRepair.at).toISOString(), result: this.lastRepair.result } : null,
    };
  }
}

const youtubeHealth = new YoutubeHealth();

module.exports = { YoutubeHealth, youtubeHealth, isYoutubeBlock };
