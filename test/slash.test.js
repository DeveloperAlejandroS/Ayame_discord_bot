'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = path.join(os.tmpdir(), 'ayame-slash-test');
const log = console.log; console.log = () => {};
const { COMMAND_DEFS, PREFIX_COMMANDS, BY_NAME, slashCommandData } = require('../src/registry');
const slash = require('../src/slash');
const { helpEmbed } = require('../src/commands');
console.log = log;

function fakeInteraction() {
  const calls = [];
  return {
    calls,
    guildId: 'g', guild: {}, channel: {}, member: {}, user: { id: 'u', username: 'u' },
    replied: false, deferred: false,
    reply: async p => { calls.push(['reply', p]); },
    deferReply: async () => { calls.push(['defer']); },
    editReply: async p => { calls.push(['editReply', p]); },
    deleteReply: async () => { calls.push(['deleteReply']); },
    followUp: async p => { calls.push(['followUp', p]); return { id: 'm2' }; },
  };
}

test('las definiciones son válidas para Discord', () => {
  const data = slashCommandData();
  assert.equal(data.length, COMMAND_DEFS.length);
  assert.ok(data.length <= 100);
  for (const d of data) {
    assert.match(d.name, /^[a-z0-9_-]{1,32}$/);
    assert.ok(d.description.length >= 1 && d.description.length <= 100, d.name);
  }
});

test('alias de prefijo y sin prototipo', () => {
  assert.equal(PREFIX_COMMANDS.p, PREFIX_COMMANDS.play);
  assert.equal(PREFIX_COMMANDS.fs, BY_NAME.get('forceskip').run);
  assert.equal(PREFIX_COMMANDS.constructor, undefined);
  assert.equal(PREFIX_COMMANDS.toString, undefined);
});

test('toArgs convierte opciones en argumentos', () => {
  const opts = (values) => ({ options: {
    getString: n => values[n] ?? null,
    getInteger: n => values[n] ?? null,
    getBoolean: n => values[n] ?? null,
    getRole: n => values[n] ?? null,
  } });
  assert.deepEqual(BY_NAME.get('play').toArgs(opts({ query: 'lofi  beats', shuffle: true })), ['lofi', 'beats', 'shuffle']);
  assert.deepEqual(BY_NAME.get('move').toArgs(opts({ from: 3, to: 1 })), ['3', '1']);
  assert.deepEqual(BY_NAME.get('volume').toArgs(opts({})), []);
  assert.deepEqual(BY_NAME.get('dj').toArgs(opts({ role: { id: '55' } })), ['55']);
  assert.deepEqual(BY_NAME.get('dj').toArgs(opts({ off: true, role: { id: '55' } })), ['off']);
  assert.deepEqual(BY_NAME.get('voteskip').toArgs(opts({ enabled: false })), ['off']);
});

test('asMessage: primera respuesta con reply, luego followUp', async () => {
  const i = fakeInteraction();
  const m = slash.asMessage(i);
  const h = await m.reply({ content: 'a' });
  await h.edit({ content: 'b' });
  await m.reply({ content: 'c' });
  await m.finish();
  assert.deepEqual(i.calls.map(c => c[0]), ['reply', 'editReply', 'followUp']);
  assert.equal(m.author.id, 'u');
});

test('asMessage: si tarda, difiere y luego edita', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const i = fakeInteraction();
  const m = slash.asMessage(i);
  t.mock.timers.tick(2100);
  await m.reply({ content: 'tarde' });
  assert.deepEqual(i.calls.map(c => c[0]), ['defer', 'editReply']);
});

test('asMessage: si el handler no responde, se cierra igual', async () => {
  const i = fakeInteraction();
  const m = slash.asMessage(i);
  await m.finish();
  assert.equal(i.calls[0][0], 'reply');
});

test('autocompletado de /play', async () => {
  let calls = 0;
  const search = async q => { calls++; return [{ title: 'x'.repeat(120), duration: '3:00', url: `https://www.youtube.com/watch?v=${q}` }]; };
  assert.deepEqual(await slash.playChoices('a', search), []);
  assert.deepEqual(await slash.playChoices('https://youtu.be/abc', search), []);
  const r = await slash.playChoices('Lofi', search);
  assert.equal(r.length, 1);
  assert.equal(r[0].name.length, 100);
  assert.equal(r[0].value, 'https://www.youtube.com/watch?v=Lofi');
  await slash.playChoices('lofi', search); // misma búsqueda: caché
  assert.equal(calls, 1);
});

test('autocompletado de la cola', () => {
  const q = { tracks: [{ title: 'Alpha' }, { title: 'Beta' }, { title: 'Gamma' }] };
  assert.deepEqual(slash.queueChoices(q, ''), [
    { name: '1. Alpha', value: 1 }, { name: '2. Beta', value: 2 }, { name: '3. Gamma', value: 3 },
  ]);
  assert.deepEqual(slash.queueChoices(q, 'gam'), [{ name: '3. Gamma', value: 3 }]);
  assert.deepEqual(slash.queueChoices(q, '2'), [{ name: '2. Beta', value: 2 }]);
  assert.deepEqual(slash.queueChoices(null, ''), []);
});

test('ayuda: todas las páginas usan el prefijo', () => {
  for (const page of ['home', 'music', 'queue', 'games', 'server']) {
    const e = helpEmbed(page, '?').toJSON();
    assert.ok(e.description.includes('`?'), page);
    assert.ok(e.description.length < 4096);
  }
});
