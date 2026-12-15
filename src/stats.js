'use strict';

// Estadísticas de escucha por servidor, para el "Wrapped" (!wrapped) y para
// elegir canciones de "adivina la canción". Se guardan por mes en
// data/stats.json: { guilds: { [guildId]: { titles, months: { 'YYYY-MM': bucket } } } }
// bucket = { plays, seconds, songs: {url: n}, people: {id: n}, hours: [24], days: [7] }

const path = require('path');
const { JsonStore } = require('./store');

const MAX_SONGS_PER_MONTH = 600;
const MAX_TITLES = 3000;

const emptyBucket = () => ({ plays: 0, seconds: 0, songs: {}, people: {}, hours: Array(24).fill(0), days: Array(7).fill(0) });

function monthKey(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

/** Quita las entradas con menos cuenta hasta dejar `max`. */
function trim(obj, max) {
  const keys = Object.keys(obj);
  if (keys.length <= max) return obj;
  return Object.fromEntries(Object.entries(obj).sort((a, b) => b[1] - a[1]).slice(0, max));
}

function addInto(total, b) {
  total.plays += b.plays ?? 0;
  total.seconds += b.seconds ?? 0;
  for (const [k, n] of Object.entries(b.songs ?? {})) total.songs[k] = (total.songs[k] ?? 0) + n;
  for (const [k, n] of Object.entries(b.people ?? {})) total.people[k] = (total.people[k] ?? 0) + n;
  (b.hours ?? []).forEach((n, i) => { total.hours[i] += n; });
  (b.days ?? []).forEach((n, i) => { total.days[i] += n; });
  return total;
}

const top = (obj, n) => Object.entries(obj).sort((a, b) => b[1] - a[1]).slice(0, n);
const argmax = arr => arr.reduce((best, n, i) => (n > arr[best] ? i : best), 0);

class Stats {
  /**
   * @param {object} o
   * @param {string} [o.dataDir]
   * @param {JsonStore} [o.store]
   */
  constructor({ dataDir, store } = {}) {
    this.store = store ?? new JsonStore(path.join(dataDir, 'stats.json'), { debounceMs: 5000 });
  }

  _guilds() {
    const g = this.store.get('guilds');
    return g && typeof g === 'object' ? g : {};
  }

  /**
   * Apunta una canción que empieza a sonar.
   * @param {string} guildId
   * @param {{ url: string, title?: string, durationSec?: number, requesterId?: string, requester?: string }} track
   * @param {Date} [at]
   */
  record(guildId, track, at = new Date()) {
    if (!guildId || !track?.url) return;
    const guilds = this._guilds();
    const g = guilds[guildId] ?? { titles: {}, months: {} };
    const key = monthKey(at);
    const b = { ...emptyBucket(), ...(g.months[key] ?? {}) };
    b.plays += 1;
    b.seconds += Math.max(0, Math.min(Number(track.durationSec) || 0, 4 * 3600));
    b.songs = trim({ ...b.songs, [track.url]: (b.songs[track.url] ?? 0) + 1 }, MAX_SONGS_PER_MONTH);
    const who = track.requesterId || null; // el autoplay y el launcher no cuentan como persona
    if (who) b.people = { ...b.people, [who]: (b.people[who] ?? 0) + 1 };
    b.hours = [...b.hours]; b.hours[at.getHours()] += 1;
    b.days = [...b.days]; b.days[at.getDay()] += 1;
    g.months = { ...g.months, [key]: b };
    g.titles = { ...g.titles, [track.url]: String(track.title ?? 'Unknown').slice(0, 200) };
    g.durs = { ...(g.durs ?? {}), [track.url]: Math.floor(Number(track.durationSec) || 0) };
    if (Object.keys(g.titles).length > MAX_TITLES) {
      const keep = new Set(Object.values(g.months).flatMap(m => Object.keys(m.songs ?? {})));
      g.titles = Object.fromEntries(Object.entries(g.titles).filter(([u]) => keep.has(u)));
      g.durs = Object.fromEntries(Object.entries(g.durs).filter(([u]) => keep.has(u)));
    }
    this.store.set('guilds', { ...guilds, [guildId]: g });
  }

  /**
   * Resumen de un periodo: 'month' (este mes), 'year' (este año) o 'all'.
   * @returns {{ period: string, label: string, plays: number, seconds: number,
   *   topSongs: Array<{ url: string, title: string, plays: number }>,
   *   topPeople: Array<{ id: string, plays: number }>, topHour: number|null, topDay: number|null,
   *   uniqueSongs: number }}
   */
  summary(guildId, period = 'year', now = new Date()) {
    const g = this._guilds()[guildId] ?? { titles: {}, months: {} };
    const mk = monthKey(now);
    const year = String(now.getFullYear());
    const keys = Object.keys(g.months).filter(k =>
      period === 'month' ? k === mk : period === 'year' ? k.startsWith(`${year}-`) : true);
    const total = keys.reduce((t, k) => addInto(t, g.months[k]), emptyBucket());
    const label = period === 'month' ? mk : period === 'year' ? year : 'all time';
    return {
      period, label,
      plays: total.plays,
      seconds: total.seconds,
      uniqueSongs: Object.keys(total.songs).length,
      topSongs: top(total.songs, 5).map(([url, plays]) => ({ url, title: g.titles[url] ?? url, plays })),
      topPeople: top(total.people, 5).map(([id, plays]) => ({ id, plays })),
      topHour: total.plays ? argmax(total.hours) : null,
      topDay: total.plays ? argmax(total.days) : null,
    };
  }

  /** Canciones más escuchadas del servidor (para el juego), de más a menos. */
  topTracks(guildId, limit = 50) {
    const g = this._guilds()[guildId];
    if (!g) return [];
    const total = Object.values(g.months).reduce((t, b) => addInto(t, b), emptyBucket());
    return top(total.songs, limit).map(([url, plays]) => ({ url, title: g.titles[url] ?? null, durationSec: g.durs?.[url] ?? 0, plays }))
      .filter(t => t.title);
  }

  flush() { this.store.flush?.(); }
}

let instance = null;
function setStats(s) { instance = s; }
function getStats() { return instance; }

module.exports = { Stats, monthKey, setStats, getStats };
