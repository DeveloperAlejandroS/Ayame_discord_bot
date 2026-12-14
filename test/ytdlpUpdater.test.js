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
