'use strict';

// Almacenamiento sencillo en JSON para ajustes por servidor (prefijo, rol DJ,
// canal de avisos...). Es un formato neutro: lo lee igual el bot en Node que
// el launcher en Rust. Escribe en un archivo temporal y luego lo renombra para
// no dejar el JSON a medias si el proceso se corta.

const fs   = require('fs');
const path = require('path');

class JsonStore {
  /**
   * @param {string} file ruta del archivo JSON
   * @param {{ debounceMs?: number }} [opts]
   */
  constructor(file, { debounceMs = 250 } = {}) {
    this.file = file;
    this.debounceMs = debounceMs;
    this._timer = null;
    this.data = this._load();
  }

  _load() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (err) {
      if (err.code !== 'ENOENT') {
        // Archivo corrupto: se guarda una copia y se empieza de cero.
        const backup = `${this.file}.corrupt-${Date.now()}`;
        try { fs.renameSync(this.file, backup); } catch {}
        console.error(`[Store] ${path.basename(this.file)} no se pudo leer (${err.message}); copia en ${backup}`);
      }
      return {};
    }
  }

  get(key, fallback = undefined) {
    return Object.hasOwn(this.data, key) ? this.data[key] : fallback;
  }

  set(key, value) {
    if (value === undefined) delete this.data[key];
    else this.data[key] = value;
    this._scheduleSave();
  }

  /** Mezcla `patch` con el objeto guardado en `key`. */
  update(key, patch) {
    const next = { ...(this.get(key) ?? {}), ...patch };
    for (const k of Object.keys(next)) if (next[k] === undefined) delete next[k];
    this.set(key, next);
    return next;
  }

  _scheduleSave() {
    if (this._timer) return;
    this._timer = setTimeout(() => { this._timer = null; this.flush(); }, this.debounceMs);
    this._timer.unref?.();
  }

  /** Guarda ya, sin esperar. */
  flush() {
    if (this._timer) { clearTimeout(this._timer); this._timer = null; }
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2) + '\n');
    fs.renameSync(tmp, this.file);
  }
}

/** Ajustes por servidor en data/guilds.json. */
class GuildSettings {
  constructor(dataDir, defaults) {
    this.store = new JsonStore(path.join(dataDir, 'guilds.json'));
    this.defaults = defaults;
  }

  get(guildId) {
    return { ...this.defaults, ...(this.store.get(guildId) ?? {}) };
  }

  set(guildId, patch) {
    this.store.update(guildId, patch);
    return this.get(guildId);
  }

  flush() { this.store.flush(); }
}

module.exports = { JsonStore, GuildSettings };
