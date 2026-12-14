'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { JsonStore, GuildSettings } = require('../src/store');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ayame-store-'));

test('guarda y vuelve a cargar', () => {
  const file = path.join(tmp(), 'sub', 's.json');
  const a = new JsonStore(file);
  a.set('x', { n: 1 });
  a.flush();
  assert.deepEqual(new JsonStore(file).get('x'), { n: 1 });
  assert.equal(fs.existsSync(`${file}.tmp`), false);
});

test('archivo corrupto: copia de seguridad y empieza vacío', (t) => {
  t.mock.method(console, 'error', () => {});
  const dir = tmp();
  const file = path.join(dir, 's.json');
  fs.writeFileSync(file, '{ roto');
  const s = new JsonStore(file);
  assert.deepEqual(s.data, {});
  assert.ok(fs.readdirSync(dir).some(f => f.startsWith('s.json.corrupt-')));
});

test('ajustes por servidor con valores por defecto', () => {
  const dir = tmp();
  const g = new GuildSettings(dir, { prefix: '!' });
  assert.equal(g.get('1').prefix, '!');
  g.set('1', { prefix: '?' });
  assert.equal(g.get('1').prefix, '?');
  assert.equal(g.get('2').prefix, '!');
  g.set('1', { prefix: undefined });
  assert.equal(g.get('1').prefix, '!');
  g.flush();
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'guilds.json'), 'utf8')), { 1: {} });
});
