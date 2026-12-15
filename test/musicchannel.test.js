'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ayame-mc-'));

const test = require('node:test');
const assert = require('node:assert');
const { musicOnly, musicChannelOf } = require('../src/commands');
const { guildSettings } = require('../src/settings');
const { MUSIC_COMMANDS, BY_NAME } = require('../src/registry');

const GUILD = 'g-mc';
const guild = { id: GUILD, channels: { cache: new Map([['music', { id: 'music', isTextBased: () => true }]]) } };
const msg = (channelId, extra = {}) => {
  const replies = [];
  return {
    guildId: GUILD, guild, channel: { id: channelId }, replies,
    reply: async d => { replies.push(d); return { delete: async () => {} }; },
    ...extra,
  };
};

test('musicchannel: sin canal puesto, la música va en cualquier canal', async () => {
  guildSettings.set(GUILD, { musicChannelId: null });
  let ran = false;
  await musicOnly(() => { ran = true; })(msg('general'), []);
  assert.ok(ran);
});

test('musicchannel: en otro canal no se ejecuta y avisa', async () => {
  guildSettings.set(GUILD, { musicChannelId: 'music' });
  let ran = false;
  const m = msg('general');
  await musicOnly(() => { ran = true; })(m, []);
  assert.strictEqual(ran, false);
  assert.match(m.replies[0].content, /<#music>/);
});

test('musicchannel: en la barra el aviso es efímero', async () => {
  guildSettings.set(GUILD, { musicChannelId: 'music' });
  const m = msg('general', { isInteraction: true });
  await musicOnly(() => {})(m, []);
  assert.ok(m.replies[0].flags);
});

test('musicchannel: en su canal sí se ejecuta', async () => {
  guildSettings.set(GUILD, { musicChannelId: 'music' });
  let ran = false;
  await musicOnly(() => { ran = true; })(msg('music'), []);
  assert.ok(ran);
  assert.strictEqual(musicChannelOf(guild).id, 'music');
});

test('musicchannel: si el canal ya no existe no bloquea', async () => {
  guildSettings.set(GUILD, { musicChannelId: 'borrado' });
  let ran = false;
  await musicOnly(() => { ran = true; })(msg('general'), []);
  assert.ok(ran);
  guildSettings.set(GUILD, { musicChannelId: null });
});

test('musicchannel: los de juegos y social no son de música', () => {
  for (const n of ['freegames', 'deals', 'alerts', 'trivia', 'tts', 'help', 'musicchannel']) assert.ok(!MUSIC_COMMANDS.has(n), n);
  for (const n of MUSIC_COMMANDS) assert.ok(BY_NAME.has(n), n);
});
