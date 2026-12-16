'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const log = console.log; console.log = () => {};
const { parseUpdateOutput } = require('../src/ytdlpUpdater');
console.log = log;

test('interpreta la salida de yt-dlp -U', () => {
  assert.equal(parseUpdateOutput(0, 'Current version: stable@2026.11.01\nUpdated yt-dlp to stable@2026.12.10').status, 'updated');
  assert.equal(parseUpdateOutput(0, 'Latest version: stable@2026.12.10\nyt-dlp is up to date (stable@2026.12.10)').status, 'current');
  assert.equal(parseUpdateOutput(1, 'ERROR: You installed yt-dlp with pip or using the wheel from PyPi; Use that to update').status, 'unsupported');
  assert.equal(parseUpdateOutput(1, 'ERROR: Unable to write to C:\\x').status, 'error');
  assert.equal(parseUpdateOutput(-1, 'yt-dlp no está instalado').status, 'error');
});

test('parseFfmpegVersion', () => {
  const { parseFfmpegVersion } = require('../src/ffmpeg');
  assert.equal(parseFfmpegVersion('ffmpeg version 7.1 Copyright (c) 2000-2024'), '7.1');
  assert.equal(parseFfmpegVersion('ffmpeg version 7.1-full_build-www.gyan.dev Copyright'), '7.1');
  assert.equal(parseFfmpegVersion('ffmpeg version n6.0.1 Copyright'), '6.0.1');
  assert.equal(parseFfmpegVersion('ffmpeg version N-129398-gbfce5ca571-20261129 Copyright'), 'N-129398-gbfce5ca571-20261129');
  assert.equal(parseFfmpegVersion('bash: ffmpeg: command not found'), null);
  assert.equal(parseFfmpegVersion(''), null);
});

test('sumFor: saca el hash del zip de SHA2-256SUMS', () => {
  const { sumFor } = require('../src/ytdlpUpdater');
  const h = 'a'.repeat(64);
  const sums = `${'b'.repeat(64)}  yt-dlp.exe\n${h}  yt-dlp_win.zip\n`;
  assert.equal(sumFor(sums, 'yt-dlp_win.zip'), h);
  assert.equal(sumFor(sums, 'yt-dlp_x86.exe'), null);
});

test('isFolderBuild: solo si hay _internal junto al exe', () => {
  const fs = require('fs'), os = require('os'), path = require('path');
  const { isFolderBuild } = require('../src/ytdlpUpdater');
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ytf-'));
  const exe = path.join(d, 'yt-dlp.exe');
  fs.writeFileSync(exe, '');
  assert.equal(isFolderBuild(exe), false);
  fs.mkdirSync(path.join(d, '_internal'));
  assert.equal(isFolderBuild(exe), process.platform === 'win32');
  assert.equal(isFolderBuild(null), false);
  fs.rmSync(d, { recursive: true, force: true });
});
