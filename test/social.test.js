'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { JsonStore } = require('../src/store');
const { Social, parseWhen, parseClockTime, parseBirthday, birthdaysToday } = require('../src/social');
const { parsePoll } = require('../src/socialCommands');

const tmpStore = () => new JsonStore(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ayame-so-')), 'social.json'), { debounceMs: 0 });

test('parseClockTime: 21:00, 9pm, 9:30pm; "2h" no es una hora', () => {
  assert.deepEqual(parseClockTime('21:00'), { h: 21, m: 0 });
  assert.deepEqual(parseClockTime('9pm'), { h: 21, m: 0 });
  assert.deepEqual(parseClockTime('9:30pm'), { h: 21, m: 30 });
  assert.deepEqual(parseClockTime('12am'), { h: 0, m: 0 });
  assert.equal(parseClockTime('25:00'), null);
  assert.equal(parseClockTime('2h'), null);
});

test('parseWhen: duraciones, horas de hoy/mañana y el resto del texto', () => {
  const now = new Date(2026, 11, 15, 18, 0, 0);
  const a = parseWhen(['2h', 'Valorant'], now);
  assert.equal(a.at, now.getTime() + 2 * 3_600_000);
  assert.deepEqual(a.rest, ['Valorant']);
  const b = parseWhen(['21:00', 'LoL', 'ranked'], now);
  assert.equal(new Date(b.at).getHours(), 21);
  assert.equal(new Date(b.at).getDate(), 15);
  assert.deepEqual(b.rest, ['LoL', 'ranked']);
  const c = parseWhen(['10:00'], now); // ya pasó: mañana
  assert.equal(new Date(c.at).getDate(), 16);
  const d = parseWhen(['mañana', '20:30', 'Minecraft'], now);
  assert.equal(new Date(d.at).getDate(), 16);
  assert.equal(new Date(d.at).getMinutes(), 30);
  assert.equal(parseWhen(['en', '30m', 'x'], now).at, now.getTime() + 30 * 60_000);
  assert.equal(parseWhen(['Valorant'], now), null);
  assert.equal(parseWhen(['mañana', 'Valorant'], now), null);
  assert.equal(parseWhen(['5', 'x'], now), null);
});

test('parseBirthday: dd/mm con validación', () => {
  assert.equal(parseBirthday('25/12'), '12-25');
  assert.equal(parseBirthday('1-3-1999'), '03-01');
  assert.equal(parseBirthday('29/02'), '02-29');
  assert.equal(parseBirthday('31/04'), null);
  assert.equal(parseBirthday('12/13'), null);
  assert.equal(parseBirthday('hola'), null);
});

test('cumpleaños del 29/02 se celebran el 28/02 en años no bisiestos', () => {
  const map = { a: '02-29', b: '02-28', c: '12-25' };
  assert.deepEqual(birthdaysToday(map, new Date(2027, 1, 28)).sort(), ['a', 'b']);
  assert.deepEqual(birthdaysToday(map, new Date(2028, 1, 28)), ['b']);
  assert.deepEqual(birthdaysToday(map, new Date(2028, 1, 29)), ['a']);
});

test('parsePoll: pregunta y de 2 a 10 opciones', () => {
  assert.deepEqual(parsePoll('¿A qué jugamos? | Valorant | LoL'), { question: '¿A qué jugamos?', answers: ['Valorant', 'LoL'] });
  assert.equal(parsePoll('solo pregunta | una'), null);
  assert.equal(parsePoll(`q | ${Array.from({ length: 11 }, (_, i) => i).join(' | ')}`), null);
});

test('quedada: aviso 10 min antes, luego "es la hora", una sola vez', async () => {
  let now = 1_000_000;
  const calls = [];
  const s = new Social({ store: tmpStore(), now: () => now, handlers: {
    eventSoon: async ev => calls.push(['soon', ev.title]),
    eventStart: async ev => calls.push(['start', ev.title]),
  } });
  const ev = s.createEvent({ guildId: 'g', channelId: 'c', creatorId: 'u1', title: 'Valorant', at: now + 30 * 60_000 });
  assert.equal(ev.rsvp.u1, 'yes');
  s.rsvp(ev.id, 'u2', 'late');
  assert.equal(s.getEvent(ev.id).rsvp.u2, 'late');
  assert.equal(s.rsvp(ev.id, 'u3', 'maybe'), null);
  await s.tick();
  assert.deepEqual(calls, []);
  now += 21 * 60_000;
  await s.tick(); await s.tick();
  assert.deepEqual(calls, [['soon', 'Valorant']]);
  now += 10 * 60_000;
  await s.tick(); await s.tick();
  assert.deepEqual(calls, [['soon', 'Valorant'], ['start', 'Valorant']]);
  assert.equal(s.getEvent(ev.id).done, true);
  assert.equal(s.rsvp(ev.id, 'u2', 'yes'), null); // cerrada
});

test('recordatorios: vencen una vez; los muy viejos se descartan', async () => {
  let now = 10_000_000_000;
  const got = [];
  const s = new Social({ store: tmpStore(), now: () => now, handlers: { reminder: async (r, late) => got.push([r.text, late]) } });
  s.addReminder({ guildId: 'g', channelId: 'c', userId: 'u', text: 'ropa', at: now + 60_000 });
  s.addReminder({ guildId: 'g', channelId: 'c', userId: 'u', text: 'viejo', at: now - 7 * 3_600_000 });
  assert.equal(s.reminders('u').length, 2);
  await s.tick();
  assert.deepEqual(got, []);
  assert.equal(s.reminders('u').length, 1); // el viejo se descartó
  now += 61_000;
  await s.tick(); await s.tick();
  assert.deepEqual(got, [['ropa', false]]);
  assert.equal(s.reminders('u').length, 0);
});

test('borrar recordatorio por número', () => {
  const s = new Social({ store: tmpStore(), now: () => 0 });
  s.addReminder({ guildId: 'g', channelId: 'c', userId: 'u', text: 'b', at: 200 });
  s.addReminder({ guildId: 'g', channelId: 'c', userId: 'u', text: 'a', at: 100 });
  assert.equal(s.removeReminder('u', 1).text, 'a');
  assert.equal(s.removeReminder('u', 5), null);
  assert.deepEqual(s.reminders('u').map(r => r.text), ['b']);
});

test('cumpleaños: felicita una vez al día desde las 9', async () => {
  let now = new Date(2026, 11, 25, 8, 0).getTime();
  const got = [];
  const s = new Social({ store: tmpStore(), now: () => now, handlers: { birthdays: async (g, users) => got.push([g, users]) } });
  s.setBirthday('g', 'u1', '12-25');
  s.setBirthday('g', 'u2', '01-01');
  await s.tick();
  assert.deepEqual(got, []);
  now = new Date(2026, 11, 25, 9, 1).getTime();
  await s.tick(); await s.tick();
  assert.deepEqual(got, [['g', ['u1']]]);
  s.setBirthday('g', 'u1', null);
  assert.deepEqual(s.birthdays('g'), { u2: '01-01' });
});
