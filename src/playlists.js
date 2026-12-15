'use strict';

// Playlists por usuario, guardadas en data/playlists.json. Son de la persona,
// no del servidor: las puede cargar en cualquier servidor donde esté el bot.

const path = require('path');
const { JsonStore } = require('./store');

const MAX_PLAYLISTS = 25;
const MAX_TRACKS    = 500;
const NAME_RE       = /^[\p{L}\p{N} _-]{1,32}$/u;

class PlaylistError extends Error {}

class Playlists {
  constructor(dataDir) {
    this.store = new JsonStore(path.join(dataDir, 'playlists.json'));
  }

  static normalize(name) {
    const n = String(name ?? '').trim().replace(/\s+/g, ' ');
    if (!NAME_RE.test(n)) throw new PlaylistError('El nombre debe tener de 1 a 32 letras, números, espacios, - o _.');
    return n;
  }

  _user(userId) { return this.store.get(String(userId)) ?? {}; }

  _key(userId, name) {
    const lists = this._user(userId);
    const wanted = Playlists.normalize(name).toLowerCase();
    return Object.keys(lists).find(k => k.toLowerCase() === wanted) ?? null;
  }

  list(userId) {
    return Object.entries(this._user(userId)).map(([name, tracks]) => ({ name, count: tracks.length }));
  }

  get(userId, name) {
    const key = this._key(userId, name);
    return key ? { name: key, tracks: this._user(userId)[key] } : null;
  }

  /** Crea o reemplaza una playlist con `tracks`. */
  save(userId, name, tracks) {
    const lists = { ...this._user(userId) };
    const key = this._key(userId, name) ?? Playlists.normalize(name);
    if (!lists[key] && Object.keys(lists).length >= MAX_PLAYLISTS) {
      throw new PlaylistError(`Máximo ${MAX_PLAYLISTS} playlists por persona.`);
    }
    lists[key] = tracks.slice(0, MAX_TRACKS).map(clean);
    this.store.set(String(userId), lists);
    return { name: key, count: lists[key].length, truncated: tracks.length > MAX_TRACKS };
  }

  /** Añade canciones al final (crea la playlist si no existe). */
  add(userId, name, tracks) {
    const existing = this.get(userId, name);
    const merged = [...(existing?.tracks ?? []), ...tracks];
    if (existing && existing.tracks.length >= MAX_TRACKS) throw new PlaylistError(`La playlist ya tiene ${MAX_TRACKS} canciones.`);
    return this.save(userId, existing?.name ?? name, merged);
  }

  removeTrack(userId, name, index) {
    const pl = this.get(userId, name);
    if (!pl) return null;
    if (index < 1 || index > pl.tracks.length) return null;
    const tracks = [...pl.tracks];
    const [removed] = tracks.splice(index - 1, 1);
    this.save(userId, pl.name, tracks);
    return removed;
  }

  delete(userId, name) {
    const key = this._key(userId, name);
    if (!key) return false;
    const lists = { ...this._user(userId) };
    delete lists[key];
    this.store.set(String(userId), Object.keys(lists).length ? lists : undefined);
    return true;
  }

  flush() { this.store.flush(); }
}

function clean(t) {
  return { title: t.title, url: t.url, duration: t.duration, durationSec: t.durationSec ?? 0, thumbnail: t.thumbnail };
}

module.exports = { Playlists, PlaylistError, MAX_PLAYLISTS, MAX_TRACKS };
