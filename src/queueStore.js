'use strict';

// Guarda la cola de cada servidor en data/queues/<servidor>.json para poder
// recuperarla si el bot se reinicia (Stop/Start del launcher, un cuelgue...).

const fs   = require('fs');
const path = require('path');

const MAX_AGE_MS = 24 * 60 * 60 * 1000; // más vieja que esto no se recupera

class QueueStore {
  constructor(dataDir) {
    this.dir = path.join(dataDir, 'queues');
    this._timers = new Map();
  }

  _file(guildId) {
    if (!/^\d+$/.test(String(guildId))) throw new Error('guildId no válido');
    return path.join(this.dir, `${guildId}.json`);
  }

  save(state) {
    if (!state?.guildId) return;
    if (!state.current && !state.tracks?.length) return this.remove(state.guildId);
    fs.mkdirSync(this.dir, { recursive: true });
    const file = this._file(state.guildId);
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(state) + '\n');
    fs.renameSync(`${file}.tmp`, file);
  }

  /** Guarda como mucho una vez cada `ms` por servidor. */
  saveSoon(guildId, getState, ms = 2000) {
    if (this._timers.has(guildId)) return;
    const t = setTimeout(() => {
      this._timers.delete(guildId);
      try { const s = getState(); if (s) this.save(s); } catch (err) { console.error('[QueueStore]', err.message); }
    }, ms);
    t.unref?.();
    this._timers.set(guildId, t);
  }

  cancel(guildId) {
    clearTimeout(this._timers.get(guildId));
    this._timers.delete(guildId);
  }

  load(guildId, now = Date.now()) {
    try {
      const state = JSON.parse(fs.readFileSync(this._file(guildId), 'utf8'));
      if (now - Date.parse(state.savedAt) > MAX_AGE_MS) return null;
      return state;
    } catch {
      return null;
    }
  }

  remove(guildId) {
    this.cancel(guildId);
    try { fs.rmSync(this._file(guildId), { force: true }); } catch {}
  }

  /** Servidores con una cola guardada. */
  list() {
    try {
      return fs.readdirSync(this.dir).filter(f => /^\d+\.json$/.test(f)).map(f => f.slice(0, -5));
    } catch {
      return [];
    }
  }
}

module.exports = { QueueStore, MAX_AGE_MS };
