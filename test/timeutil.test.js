'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseClock, parseSeek, formatClock } = require('../src/timeutil');

test('parseClock', () => {
  assert.equal(parseClock('90'), 90);
  assert.equal(parseClock('1:30'), 90);
  assert.equal(parseClock('1:02:03'), 3723);
  assert.equal(parseClock('1:60'), null);
  assert.equal(parseClock('abc'), null);
  assert.equal(parseClock(''), null);
  assert.equal(parseClock('1:2:3:4'), null);
});

test('parseSeek absoluto y relativo', () => {
  assert.deepEqual(parseSeek('1:30'), { seconds: 90, relative: false });
  assert.deepEqual(parseSeek('+15'), { seconds: 15, relative: true });
  assert.deepEqual(parseSeek('-1:00'), { seconds: -60, relative: true });
  assert.equal(parseSeek(undefined), null);
  assert.equal(parseSeek('+'), null);
});

test('formatClock', () => {
  assert.equal(formatClock(0), '0:00');
  assert.equal(formatClock(65.9), '1:05');
  assert.equal(formatClock(3723), '1:02:03');
  assert.equal(formatClock(-5), '0:00');
});
