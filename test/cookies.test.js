'use strict';
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { cookieArgs } = require('../src/ytdlp');

test('cookieArgs: sin nada, sin cookies', () => {
  assert.deepStrictEqual(cookieArgs({}, () => false), []);
});

test('cookieArgs: YTDLP_COOKIES existente gana', () => {
  assert.deepStrictEqual(cookieArgs({ YTDLP_COOKIES: 'C:\\c.txt', YTDLP_COOKIES_FROM_BROWSER: 'firefox' }, () => true), ['--cookies', 'C:\\c.txt']);
});

test('cookieArgs: YTDLP_COOKIES inexistente cae al navegador', () => {
  assert.deepStrictEqual(cookieArgs({ YTDLP_COOKIES: 'x.txt', YTDLP_COOKIES_FROM_BROWSER: 'firefox' }, () => false), ['--cookies-from-browser', 'firefox']);
});

test('cookieArgs: cookies.txt en la carpeta del bot', () => {
  const args = cookieArgs({}, p => path.basename(p) === 'cookies.txt');
  assert.strictEqual(args[0], '--cookies');
  assert.strictEqual(path.basename(args[1]), 'cookies.txt');
});
