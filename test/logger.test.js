'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Logger, localDay } = require('../src/logger');

function capture(opts) {
  const out = [], err = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ayame-log-'));
  const logger = new Logger({ dir, write: { out: s => out.push(s), err: s => err.push(s) }, ...opts });
  return { logger, out, err, dir };
}

test('consola sin prefijos, para que el launcher lea [AYAME:...]', async () => {
  const { logger, out } = capture({ toFile: false });
  logger.info('[AYAME:IDLE]');
  assert.deepEqual(out, ['[AYAME:IDLE]\n']);
});

test('filtra por nivel y separa stdout/stderr', () => {
  const { logger, out, err } = capture({ level: 'warn', toFile: false });
  logger.debug('d'); logger.info('i'); logger.warn('w'); logger.error('e');
  assert.deepEqual(out, []);
  assert.deepEqual(err, ['w\n', 'e\n']);
});

test('escribe archivo con hora y nivel', async () => {
  const { logger, dir } = capture({ now: () => new Date(2026, 11, 14, 10, 0, 0) });
  logger.error('fallo %d', 42);
  await logger.close();
  const file = path.join(dir, `ayame-${localDay(new Date(2026, 11, 14))}.log`);
  const text = fs.readFileSync(file, 'utf8');
  assert.match(text, /^2026-12-14T10:00:00\.000[+-]\d{2}:\d{2} ERROR fallo 42\n$/);
});

test('borra logs más viejos que keepDays', async () => {
  const { logger, dir } = capture({ keepDays: 2, now: () => new Date(2026, 11, 14) });
  fs.writeFileSync(path.join(dir, 'ayame-2026-12-01.log'), 'viejo');
  fs.writeFileSync(path.join(dir, 'ayame-2026-12-13.log'), 'reciente');
  fs.writeFileSync(path.join(dir, 'otro.txt'), 'no tocar');
  logger.info('hola');
  await logger.close();
  const files = fs.readdirSync(dir).sort();
  assert.deepEqual(files, ['ayame-2026-12-13.log', 'ayame-2026-12-14.log', 'otro.txt']);
});

test('emite cada línea para la API', () => {
  const { logger } = capture({ toFile: false });
  const lines = [];
  logger.on('line', l => lines.push(l));
  logger.warn('cuidado');
  assert.equal(lines.length, 1);
  assert.equal(lines[0].level, 'warn');
  assert.equal(lines[0].text, 'cuidado');
});
