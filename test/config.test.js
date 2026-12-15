'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { loadConfig } = require('../src/config');

test('valores por defecto', () => {
  const c = loadConfig({}, '/bot');
  assert.equal(c.prefix, '!');
  assert.equal(c.log.level, 'info');
  assert.equal(c.log.toFile, true);
  assert.equal(c.idleTimeoutMs, 3 * 60 * 1000);
  assert.equal(c.api.enabled, true);
  assert.equal(c.api.host, '127.0.0.1');
  assert.equal(c.api.port, 47823);
  assert.equal(c.ytdlp.autoUpdate, true);
  assert.equal(c.dataDir, path.resolve('/bot', 'data'));
  assert.equal(c.api.infoFile, path.resolve('/bot', '.ayame-api.json'));
});

test('lee variables y valida', () => {
  const c = loadConfig({
    DISCORD_TOKEN: 'abc', PREFIX: ' ? ', LOG_LEVEL: 'DEBUG', LOG_TO_FILE: 'false',
    IDLE_TIMEOUT_MIN: '999', API_PORT: 'nope', YTDLP_AUTO_UPDATE: 'off', API_ENABLED: '0',
  }, '/bot');
  assert.equal(c.token, 'abc');
  assert.equal(c.prefix, '?');
  assert.equal(c.log.level, 'debug');
  assert.equal(c.log.toFile, false);
  assert.equal(c.idleTimeoutMs, 120 * 60 * 1000); // limitado al máximo
  assert.equal(c.api.port, 47823);                // valor inválido → por defecto
  assert.equal(c.ytdlp.autoUpdate, false);
  assert.equal(c.api.enabled, false);
});

test('nivel de log desconocido → info', () => {
  assert.equal(loadConfig({ LOG_LEVEL: 'verbose' }).log.level, 'info');
});

test('la configuración es inmutable', () => {
  const c = loadConfig({});
  assert.throws(() => { 'use strict'; c.prefix = '?'; });
});

test('audio: URL directa activada salvo AUDIO_DIRECT_URL=false', () => {
  assert.equal(loadConfig({}).audio.directUrl, true);
  assert.equal(loadConfig({ AUDIO_DIRECT_URL: 'false' }).audio.directUrl, false);
});
