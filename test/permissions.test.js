'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { PermissionFlagsBits } = require('discord.js');
const { isDJ, canControl, listenersOf, votesNeeded } = require('../src/permissions');

function member(id, { admin = false, roles = [], bot = false } = {}) {
  return {
    id,
    user: { bot },
    permissions: { has: p => admin && p === PermissionFlagsBits.ManageGuild },
    roles: { cache: { has: r => roles.includes(r) } },
  };
}
function channel(...members) {
  return { members: new Map(members.map(m => [m.id, m])) };
}

test('sin rol DJ todos controlan', () => {
  assert.equal(canControl(member('1'), { djRoleId: null }, channel()), true);
});

test('con rol DJ: DJ, admin o solo con el bot', () => {
  const s = { djRoleId: 'dj' };
  const djm = member('1', { roles: ['dj'] });
  const admin = member('2', { admin: true });
  const normal = member('3');
  const other = member('4');
  const bot = member('99', { bot: true });
  assert.equal(isDJ(djm, s), true);
  assert.equal(isDJ(admin, s), true);
  assert.equal(isDJ(normal, s), false);
  assert.equal(canControl(normal, s, channel(normal, other, bot)), false);
  assert.equal(canControl(normal, s, channel(normal, bot)), true); // solo con el bot
  assert.equal(canControl(djm, s, channel(djm, other)), true);
});

test('listenersOf ignora bots', () => {
  assert.equal(listenersOf(channel(member('1'), member('2', { bot: true }))).length, 1);
  assert.deepEqual(listenersOf(null), []);
});

test('votos necesarios', () => {
  assert.equal(votesNeeded(1), 1);
  assert.equal(votesNeeded(2), 1);
  assert.equal(votesNeeded(3), 2);
  assert.equal(votesNeeded(4), 2);
  assert.equal(votesNeeded(5), 3);
});
