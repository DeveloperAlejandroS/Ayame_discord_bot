'use strict';

// Historial de canciones reproducidas, para el launcher (GET /history).
// Se guardan las últimas 100 en memoria y en data/history.json (escritura
// diferida), así que sobrevive a los reinicios.

const path = require('path');
const { JsonStore } = require('./store');

const MAX_ITEMS = 100;

class History {
  /**
   * @param {object} o
   * @param {string} [o.dataDir]
   * @param {JsonStore} [o.store]
   * @param {number} [o.max]
   */
  constructor({ dataDir, store, max = MAX_ITEMS } = {}) {
    this.max = max;
    this.store = store ?? new JsonStore(path.join(dataDir, 'history.json'), { debounceMs: 2000 });
    const saved = this.store.get('items');
    // Se guardan de la más antigua a la más reciente.
    this.items = Array.isArray(saved) ? saved.filter(i => i && typeof i === 'object').slice(-max) : [];
  }

  /**
   * Apunta una canción que acaba de empezar.
   * @param {{ guildId: string, guildName?: string|null, track: object, playedAt?: Date }} entry
   */
  add({ guildId, guildName = null, track, playedAt = new Date() }) {
    if (!track?.url) return null;
    const item = {
      guildId,
      guildName,
      title:       track.title ?? 'Unknown',
      url:         track.url,
      duration:    track.duration ?? null,
      durationSec: Number.isFinite(track.durationSec) ? track.durationSec : 0,
      thumbnail:   track.thumbnail ?? null,
      requester:   track.requester ?? null,
      playedAt:    playedAt.toISOString(),
    };
    this.items.push(item);
    if (this.items.length > this.max) this.items.splice(0, this.items.length - this.max);
    this.store.set('items', this.items);
    return item;
  }

  /** Las `limit` más recientes, de la más nueva a la más vieja. */
  list(limit = 30) {
    const n = Math.max(0, Math.min(this.max, Math.floor(limit)));
    return this.items.slice(Math.max(0, this.items.length - n)).reverse();
  }

  flush() { this.store.flush(); }
}

module.exports = { History, MAX_ITEMS };
