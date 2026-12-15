'use strict';

// Cosas de grupo: quedadas para jugar (con "voy / tarde / no voy" y avisos),
// recordatorios y cumpleaños. Todo se guarda en data/social.json y un reloj
// revisa cada 20 s si toca avisar de algo, así que sobrevive a los reinicios
// (lo que venciera con el bot apagado se avisa al arrancar, si no es muy viejo).

const path = require('path');
const { JsonStore } = require('./store');
const { parseDuration } = require('./timeutil');

const TICK_MS          = 20_000;
const EVENT_HEADS_UP   = 10 * 60_000;      // aviso 10 min antes de la quedada
const EVENT_KEEP_MS    = 24 * 3_600_000;   // las quedadas pasadas se borran a las 24 h
const LATE_GRACE_MS    = 6 * 3_600_000;    // avisos vencidos con el bot apagado: hasta 6 h tarde
const MAX_REMINDERS    = 25;               // por persona
const MAX_EVENTS       = 20;               // por servidor
const BIRTHDAY_HOUR    = 9;                // hora local del PC del bot

const RSVP = Object.freeze({ yes: 'yes', late: 'late', no: 'no' });

// ── Fechas escritas a mano ───────────────────────────────────────────────────

/**
 * "21:00", "9pm", "9:30pm" → { h, m } o null.
 * @param {string} t
 */
function parseClockTime(t) {
  const s = String(t ?? '').trim().toLowerCase();
  let m = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm)$/.exec(s);
  if (m) {
    let h = Number(m[1]) % 12;
    if (m[3] === 'pm') h += 12;
    const min = Number(m[2] ?? 0);
    return h < 24 && min < 60 ? { h, m: min } : null;
  }
  // "21h" no vale: se confundiría con "2h" (dentro de 2 horas).
  m = /^(\d{1,2}):(\d{2})$/.exec(s);
  if (m) {
    const h = Number(m[1]);
    const min = Number(m[2]);
    return h < 24 && min < 60 ? { h, m: min } : null;
  }
  return null;
}

const TOMORROW = new Set(['mañana', 'manana', 'tomorrow']);
const IN_WORDS = new Set(['en', 'in', 'dentro']);

/**
 * Saca la fecha del principio de los argumentos.
 * Entiende: "30m", "2h", "1h30m", "en 2h", "21:00", "9pm", "mañana 20:30".
 * Una hora que ya pasó hoy es para mañana.
 * @param {string[]} args
 * @param {Date} [now]
 * @returns {{ at: number, rest: string[] }|null}
 */
function parseWhen(args, now = new Date()) {
  const a = [...args];
  if (IN_WORDS.has(String(a[0]).toLowerCase())) a.shift();
  let tomorrow = false;
  if (TOMORROW.has(String(a[0]).toLowerCase())) { tomorrow = true; a.shift(); }

  const first = a[0];
  if (first === undefined) return null;

  const clock = parseClockTime(first);
  if (clock) {
    const d = new Date(now);
    d.setHours(clock.h, clock.m, 0, 0);
    if (tomorrow) d.setDate(d.getDate() + 1);
    else if (d.getTime() <= now.getTime()) d.setDate(d.getDate() + 1);
    return { at: d.getTime(), rest: a.slice(1) };
  }
  if (tomorrow) return null; // "mañana" sin hora
  if (/^\d+$/.test(first)) return null; // un número suelto es ambiguo aquí
  const ms = parseDuration(first);
  if (ms) return { at: now.getTime() + ms, rest: a.slice(1) };
  return null;
}

/**
 * "25/12", "25-12", "25/12/1999" → "12-25" (MM-DD) o null.
 * @param {string} text
 */
function parseBirthday(text) {
  const m = /^(\d{1,2})[/.-](\d{1,2})(?:[/.-](\d{2,4}))?$/.exec(String(text ?? '').trim());
  if (!m) return null;
  const day = Number(m[1]);
  const month = Number(m[2]);
  if (month < 1 || month > 12 || day < 1) return null;
  const max = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  if (day > max) return null;
  return `${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function todayKey(now = new Date()) {
  return `${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

function localDate(now = new Date()) {
  return `${now.getFullYear()}-${todayKey(now)}`;
}

/** Los cumpleaños del 29 de febrero se celebran el 28 en los años no bisiestos. */
function birthdaysToday(map, now = new Date()) {
  const key = todayKey(now);
  const y = now.getFullYear();
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  return Object.entries(map ?? {})
    .filter(([, d]) => d === key || (!leap && key === '02-28' && d === '02-29'))
    .map(([userId]) => userId);
}

// ── Almacén y reloj ──────────────────────────────────────────────────────────

async function safe(fn) {
  try { await fn(); } catch (err) { console.error('[Social]', err.message); }
}

class Social {
  /**
   * @param {object} o
   * @param {string} [o.dataDir]
   * @param {JsonStore} [o.store]
   * @param {() => number} [o.now]
   * @param {object} [o.handlers] funciones que mandan los mensajes a Discord
   */
  constructor({ dataDir, store, now = () => Date.now(), handlers = {} } = {}) {
    this.store = store ?? new JsonStore(path.join(dataDir, 'social.json'), { debounceMs: 500 });
    this.now = now;
    this.handlers = handlers;
    this._timer = null;
    this._ticking = false;
  }

  _list(key) {
    const v = this.store.get(key);
    return Array.isArray(v) ? v : [];
  }

  _newId() {
    return `${this.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  }

  // ── Quedadas ──
  events(guildId) {
    return this._list('events').filter(e => !guildId || e.guildId === guildId);
  }

  getEvent(id) {
    return this._list('events').find(e => e.id === id) ?? null;
  }

  createEvent({ guildId, channelId, creatorId, title, at }) {
    const all = this._list('events');
    if (all.filter(e => e.guildId === guildId && !e.done).length >= MAX_EVENTS) {
      throw new Error(`Max ${MAX_EVENTS} upcoming meetups per server.`);
    }
    const ev = { id: this._newId(), guildId, channelId, messageId: null, creatorId, title, at,
      rsvp: { [creatorId]: RSVP.yes }, remindedAt: null, startedAt: null, done: false, cancelled: false };
    this.store.set('events', [...all, ev]);
    return ev;
  }

  updateEvent(id, patch) {
    let found = null;
    const all = this._list('events').map(e => {
      if (e.id !== id) return e;
      found = { ...e, ...patch };
      return found;
    });
    if (found) this.store.set('events', all);
    return found;
  }

  rsvp(id, userId, answer) {
    const ev = this.getEvent(id);
    if (!ev || ev.done || !Object.values(RSVP).includes(answer)) return null;
    return this.updateEvent(id, { rsvp: { ...ev.rsvp, [userId]: answer } });
  }

  // ── Recordatorios ──
  reminders(userId) {
    return this._list('reminders').filter(r => !userId || r.userId === userId).sort((a, b) => a.at - b.at);
  }

  addReminder({ guildId, channelId, userId, text, at }) {
    const all = this._list('reminders');
    if (all.filter(r => r.userId === userId).length >= MAX_REMINDERS) {
      throw new Error(`Max ${MAX_REMINDERS} reminders per person.`);
    }
    const r = { id: this._newId(), guildId, channelId, userId, text: String(text).slice(0, 500), at, createdAt: this.now() };
    this.store.set('reminders', [...all, r]);
    return r;
  }

  removeReminder(userId, index) {
    const mine = this.reminders(userId);
    const target = mine[index - 1];
    if (!target) return null;
    this.store.set('reminders', this._list('reminders').filter(r => r.id !== target.id));
    return target;
  }

  // ── Cumpleaños ──
  birthdays(guildId) {
    return { ...(this.store.get('birthdays')?.[guildId] ?? {}) };
  }

  setBirthday(guildId, userId, mmdd) {
    const all = { ...(this.store.get('birthdays') ?? {}) };
    const g = { ...(all[guildId] ?? {}) };
    if (mmdd) g[userId] = mmdd; else delete g[userId];
    all[guildId] = g;
    this.store.set('birthdays', all);
  }

  // ── Reloj ──
  start() {
    this.stop();
    this._timer = setInterval(() => this.tick().catch(err => console.error('[Social]', err.message)), TICK_MS);
    this._timer.unref?.();
    setTimeout(() => this.tick().catch(err => console.error('[Social]', err.message)), 5000).unref?.();
  }

  stop() {
    if (this._timer) clearInterval(this._timer);
    this._timer = null;
  }

  /** Revisa qué toca avisar. Devuelve lo que hizo (para los tests). */
  async tick() {
    if (this._ticking) return [];
    this._ticking = true;
    const did = [];
    try {
      const now = this.now();
      const h = this.handlers;

      // Recordatorios vencidos
      const due = this._list('reminders').filter(r => r.at <= now);
      if (due.length) {
        this.store.set('reminders', this._list('reminders').filter(r => r.at > now));
        for (const r of due) {
          if (now - r.at > LATE_GRACE_MS) continue; // demasiado viejo: se descarta
          did.push(['reminder', r.id]);
          await safe(() => h.reminder?.(r, now - r.at > 60_000));
        }
      }

      // Quedadas: aviso previo y "¡es la hora!"
      for (const ev of this._list('events')) {
        if (ev.cancelled || ev.done) {
          if (now - ev.at > EVENT_KEEP_MS) this.store.set('events', this._list('events').filter(e => e.id !== ev.id));
          continue;
        }
        if (!ev.remindedAt && ev.at - now <= EVENT_HEADS_UP && ev.at > now) {
          this.updateEvent(ev.id, { remindedAt: now });
          did.push(['event-soon', ev.id]);
          await safe(() => h.eventSoon?.(this.getEvent(ev.id)));
        } else if (ev.at <= now) {
          this.updateEvent(ev.id, { startedAt: now, done: true });
          if (now - ev.at <= LATE_GRACE_MS) {
            did.push(['event-start', ev.id]);
            await safe(() => h.eventStart?.(this.getEvent(ev.id)));
          }
        }
      }

      // Cumpleaños: una vez al día, desde las 9:00 hora local
      const d = new Date(now);
      if (d.getHours() >= BIRTHDAY_HOUR) {
        const today = localDate(d);
        const done = { ...(this.store.get('birthdayRuns') ?? {}) };
        for (const [guildId, map] of Object.entries(this.store.get('birthdays') ?? {})) {
          if (done[guildId] === today) continue;
          done[guildId] = today;
          const users = birthdaysToday(map, d);
          if (users.length) {
            did.push(['birthday', guildId, users]);
            await safe(() => h.birthdays?.(guildId, users));
          }
        }
        this.store.set('birthdayRuns', done);
      }
    } finally {
      this._ticking = false;
    }
    return did;
  }

  flush() { this.store.flush?.(); }
}

let instance = null;
function setSocial(s) { instance = s; }
function getSocial() { return instance; }

module.exports = {
  Social, RSVP, parseWhen, parseClockTime, parseBirthday, birthdaysToday, todayKey,
  setSocial, getSocial, EVENT_HEADS_UP,
};
