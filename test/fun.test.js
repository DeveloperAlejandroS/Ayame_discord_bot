'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { JsonStore } = require('../src/store');
const { splitTitle, judge, matches, clipStart, norm } = require('../src/trivia');
const { Stats } = require('../src/stats');
const { cleanText, chunkText, googleUrl } = require('../src/tts');
const { wrappedEmbed, scoreboard } = require('../src/funCommands');
const { helpEmbed } = require('../src/commands');

test('splitTitle separa artista y canción y quita el ruido', () => {
  assert.deepEqual(splitTitle("Shakira - Hips Don't Lie (Official 4K Video) ft. Wyclef Jean"), { artist: 'Shakira', song: "Hips Don't Lie" });
  assert.deepEqual(splitTitle('Linkin Park - Numb [Official Music Video]'), { artist: 'Linkin Park', song: 'Numb' });
  assert.deepEqual(splitTitle('Bohemian Rhapsody'), { artist: null, song: 'Bohemian Rhapsody' });
  assert.equal(splitTitle('Juanes - A Dios Le Pido (Official Music Video) | Remastered').song, 'A Dios Le Pido');
});

test('judge: título exacto, con faltas, solo artista, o nada', () => {
  const ans = { artist: 'Linkin Park', song: 'In the End' };
  assert.equal(judge('in the end', ans), 'song');
  assert.equal(judge('esa es in the end de linkin', ans), 'song');
  assert.equal(judge('in teh end', ans), 'song');
  assert.equal(judge('linkin park', ans), 'artist');
  assert.equal(judge('numb', ans), null);
  assert.equal(judge('', ans), null);
  // títulos cortos: tienen que ir exactos
  assert.equal(matches('bad', 'Bad'), true);
  assert.equal(matches('bat', 'Bad'), false);
  assert.equal(norm('¡Despacito!'), 'despacito');
  assert.equal(judge('despasito', { artist: 'Luis Fonsi', song: 'Despacito' }), 'song');
});

test('clipStart cae entre el 25 % y el 55 %', () => {
  assert.equal(clipStart(30), 0);
  assert.equal(clipStart(200, () => 0), 50);
  assert.equal(clipStart(200, () => 0.999), 109);
});

test('stats: cuenta por mes, personas, horas y top', () => {
  const store = new JsonStore(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ayame-st-')), 's.json'), { debounceMs: 0 });
  const s = new Stats({ store });
  const at = new Date(2026, 11, 15, 21, 10); // martes
  const a = { url: 'u/a', title: 'A - Song A', durationSec: 200, requesterId: 'p1' };
  const b = { url: 'u/b', title: 'B - Song B', durationSec: 100, requesterId: 'p2' };
  s.record('g', a, at); s.record('g', a, at); s.record('g', b, at);
  s.record('g', { ...b, requesterId: null }, new Date(2025, 0, 1, 10)); // autoplay, otro año
  const y = s.summary('g', 'year', at);
  assert.equal(y.plays, 3);
  assert.equal(y.seconds, 500);
  assert.equal(y.uniqueSongs, 2);
  assert.deepEqual(y.topSongs[0], { url: 'u/a', title: 'A - Song A', plays: 2 });
  assert.deepEqual(y.topPeople, [{ id: 'p1', plays: 2 }, { id: 'p2', plays: 1 }]);
  assert.equal(y.topHour, 21);
  assert.equal(y.topDay, 2);
  assert.equal(s.summary('g', 'all', at).plays, 4);
  assert.equal(s.summary('g', 'month', at).plays, 3);
  assert.equal(s.summary('nadie', 'year', at).plays, 0);
  const tops = Object.fromEntries(s.topTracks('g').map(t => [t.url, [t.plays, t.durationSec]]));
  assert.deepEqual(tops, { 'u/a': [2, 200], 'u/b': [2, 100] });
  // embed del Wrapped
  const e = wrappedEmbed(y, 'Amigos').toJSON();
  assert.match(e.author.name, /Amigos Wrapped — 2026/);
  assert.match(e.description, /3\*\* songs/);
  assert.match(wrappedEmbed(s.summary('nadie'), 'X').toJSON().description, /No music yet/);
});

test('tts: limpia menciones/enlaces y corta en trozos', () => {
  assert.equal(cleanText('hola <@123> mira https://x.com <:pog:999> **ya**', id => (id === '123' ? 'Ale' : null)), 'hola Ale mira un enlace pog ya');
  const parts = chunkText('palabra '.repeat(60).trim(), 50);
  assert.ok(parts.every(p => p.length <= 50));
  assert.equal(parts.join(' '), 'palabra '.repeat(60).trim());
  assert.match(googleUrl('hola qué tal'), /tl=es&q=hola%20qu%C3%A9%20tal$/);
});

test('marcador ordenado con medallas', () => {
  const t = scoreboard(new Map([['a', 2], ['b', 5]]));
  assert.ok(t.indexOf('<@b>') < t.indexOf('<@a>'));
  assert.match(t, /🥇 <@b> — \*\*5\*\*/);
});

test('ayuda: página de amigos', () => {
  assert.match(helpEmbed('fun', '!').toJSON().description, /!trivia/);
});

test('personalidad: saludo al mencionarla y temas con reacción propia', () => {
  const { mentionReply, reply, COLORS } = require('../src/personality');
  assert.match(mentionReply('why do you have horns?'), /humans/);
  assert.match(mentionReply('quieres frijoles?'), /beans/);
  assert.ok(reply('hello').length > 0);
  assert.equal(COLORS.primary, 0xde3e28);
});
