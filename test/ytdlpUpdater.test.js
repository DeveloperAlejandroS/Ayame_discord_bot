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
