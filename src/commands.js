'use strict';

const { EmbedBuilder, MessageFlags, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const { VoiceConnectionStatus }               = require('@discordjs/voice');
const MusicQueue                              = require('./MusicQueue');
const {
  resolveTrack, resolvePlaylistLazy, isPlaylistUrl, isRadioUrl, cleanRadioUrl,
  extractShuffleFlag, shuffle: shuffleArray,
} = require('./resolver');
const { reply, COLORS }                       = require('./personality');
const {
  nowPlayingEmbed, pausedEmbed, addedEmbed,
  playlistEmbed, queueEmbed, errorEmbed,
  infoEmbed, playerButtons, linkText,
} = require('./ui');
const { guildSettings }                       = require('./settings');
const { isAdmin, isDJ, canControl, listenersOf, votesNeeded } = require('./permissions');
const { parseSeek, formatClock }              = require('./timeutil');

/** @type {Map<string, MusicQueue>} guildId → MusicQueue */
const queues = new Map();

/** @type {Map<string, { messageId: string, channelId: string }>} guildId → active player message */
const playerMessages = new Map();

/** @type {Map<string, string>} guildId → último canal de texto donde se usó !play */
const lastTextChannels = new Map();

function getQueue(guildId) { return queues.get(guildId) ?? null; }

/** Todas las colas activas (para la API del launcher). */
function allQueues() { return [...queues.values()]; }

/**
 * Borra la cola del mapa. Si se pasa `queue`, solo la borra si sigue siendo la
 * registrada (evita que una cola vieja al destruirse borre la nueva).
 */
function deleteQueue(guildId, queue) {
  if (queue && queues.get(guildId) !== queue) return;
  queues.delete(guildId);
  playerMessages.delete(guildId);
}

function getLastTextChannelId(guildId) { return lastTextChannels.get(guildId) ?? null; }

/**
 * Comprueba que quien da la orden está en el mismo canal de voz que el bot.
 * Devuelve un mensaje de error o null si todo está bien.
 */
function voiceGuard(member, q) {
  const userChannel = member?.voice?.channel?.id;
  if (!userChannel) return 'Join a voice channel to control playback~! 🎀';
  if (q?.voiceChannelId && q.voiceChannelId !== userChannel) {
    return 'You need to be in the same voice channel as me~! 🎀';
  }
  return null;
}

function botVoiceChannel(guild, q) {
  const id = q?.voiceChannelId ?? guild?.members?.me?.voice?.channelId;
  return id ? guild?.channels?.cache?.get(id) ?? null : null;
}

/**
 * voiceGuard + rol DJ. Devuelve { title, text } si no puede, o null.
 * `allowOwnTrack`: deja pasar si la pista afectada la pidió él.
 */
function controlGuard(member, q, guild, { ownTrack = null } = {}) {
  const v = voiceGuard(member, q);
  if (v) return { title: 'Not in Voice', text: v };
  const settings = guildSettings.get(guild.id);
  if (ownTrack?.requesterId && ownTrack.requesterId === member?.id) return null;
  if (canControl(member, settings, botVoiceChannel(guild, q))) return null;
  return { title: 'DJ Only', text: `Only DJs can do that~! 🎧 (rol <@&${settings.djRoleId}>)` };
}

function denyEmbed(g) { return errorEmbed(g.title, g.text); }

/**
 * Pide saltar la canción. Salta directo si no hay votación, si quien lo pide
 * es DJ o pidió la canción, o si con su voto se llega a la mitad de oyentes.
 * @returns {{ skipped: boolean, votes?: number, needed?: number }}
 */
function requestSkip(member, q, guild) {
  const settings = guildSettings.get(guild.id);
  const listeners = listenersOf(botVoiceChannel(guild, q));
  const needed = votesNeeded(listeners.length);
  const direct = !settings.voteSkip || isDJ(member, settings) ||
    (q.current?.requesterId && q.current.requesterId === member?.id) || needed <= 1;
  if (direct) return { skipped: true };

  q.skipVotes.add(member.id);
  const ids = new Set(listeners.map(m => m.id));
  const votes = [...q.skipVotes].filter(id => ids.has(id)).length;
  return { skipped: votes >= needed, votes, needed };
}

/** Espera a que empiece la siguiente pista (o null si no hay) tras un skip. */
function skipAndWait(q) {
  if (q.tracks.length === 0 && !q.looping) { q.skip(); return Promise.resolve(null); }
  return new Promise(resolve => {
    const onStart = track => { clearTimeout(timer); resolve(track); };
    const timer = setTimeout(() => { q.off('trackStart', onStart); resolve(null); }, 5000);
    q.once('trackStart', onStart);
    q.skip();
  });
}

// ── Queue bootstrap ───────────────────────────────────────────────────────────

async function ensureQueue(message, voiceChannel) {
  const existing = getQueue(message.guildId);
  if (existing) {
    const status = existing.connection?.state?.status;
    if (!status || status === VoiceConnectionStatus.Destroyed) {
      deleteQueue(message.guildId);
    }
  }

  let queue = getQueue(message.guildId);
  if (!queue) {
    queue = new MusicQueue(message.channel, q => deleteQueue(message.guildId, q));
    queue.volume = guildSettings.get(message.guildId).volume;
    queues.set(message.guildId, queue);
    try {
      await queue.connect(voiceChannel);
    } catch (err) {
      deleteQueue(message.guildId, queue);
      throw err;
    }
  }
  return queue;
}

// ── Player message helpers ────────────────────────────────────────────────────

/**
 * Send (or update) the persistent Now Playing message with buttons.
 * Stores reference so it can be updated on skip/pause/etc.
 */
async function sendPlayerMessage(channel, queue, guildId) {
  const embed    = nowPlayingEmbed(queue.current, queue);
  const buttons  = playerButtons(false, queue.looping);
  const payload  = { embeds: [embed], components: [buttons] };

  const existing = playerMessages.get(guildId);
  if (existing) {
    try {
      const ch  = channel;
      const msg = await ch.messages.fetch(existing.messageId);
      await msg.edit(payload);
      return;
    } catch { /* message deleted — send new one */ }
  }

  const sent = await channel.send(payload);
  playerMessages.set(guildId, { messageId: sent.id, channelId: channel.id });
}

async function updatePlayerMessage(channel, queue, guildId, paused = false) {
  const existing = playerMessages.get(guildId);
  if (!existing || !queue.current) return;
  try {
    const msg = await channel.messages.fetch(existing.messageId);
    const embed   = paused ? pausedEmbed(queue.current, queue) : nowPlayingEmbed(queue.current, queue);
    const buttons = playerButtons(paused, queue.looping);
    await msg.edit({ embeds: [embed], components: [buttons] });
  } catch { /* ignore */ }
}

async function clearPlayerMessage(channel, guildId) {
  const existing = playerMessages.get(guildId);
  if (!existing) return;
  try {
    const msg = await channel.messages.fetch(existing.messageId);
    await msg.edit({ components: [] }); // remove buttons, keep embed
  } catch {}
  playerMessages.delete(guildId);
}

// ── Button interaction handler ────────────────────────────────────────────────

async function handleButton(interaction) {
  const q = getQueue(interaction.guildId);

  if (!q?.current) {
    return interaction.reply({ embeds: [errorEmbed('Nothing Playing', 'There\'s nothing playing right now~! 🥺')], flags: MessageFlags.Ephemeral });
  }

  // Solo quien está en el mismo canal de voz que el bot puede controlar
  const member = await interaction.guild.members.fetch(interaction.user.id);
  const guardMsg = voiceGuard(member, q);
  if (guardMsg) {
    return interaction.reply({ embeds: [errorEmbed('Not in Voice', guardMsg)], flags: MessageFlags.Ephemeral });
  }

  if (interaction.customId !== 'player_skip') {
    const deny = controlGuard(member, q, interaction.guild);
    if (deny) return interaction.reply({ embeds: [denyEmbed(deny)], flags: MessageFlags.Ephemeral });
  }

  await interaction.deferUpdate();

  switch (interaction.customId) {
    case 'player_pause_resume':
      if (q.isPlaying()) {
        q.pause();
        await updatePlayerMessage(interaction.channel, q, interaction.guildId, true);
      } else if (q.isPaused()) {
        q.resume();
        await updatePlayerMessage(interaction.channel, q, interaction.guildId, false);
      }
      break;

    case 'player_skip': {
      const vote = requestSkip(member, q, interaction.guild);
      if (!vote.skipped) {
        await interaction.followUp({
          embeds: [infoEmbed('🗳️ Vote counted~!', `Skip votes: **${vote.votes}/${vote.needed}**`, 'warning')],
          flags: MessageFlags.Ephemeral,
        });
        break;
      }
      const nextTrack = await skipAndWait(q);
      if (nextTrack) {
        await sendPlayerMessage(interaction.channel, q, interaction.guildId);
      } else {
        await clearPlayerMessage(interaction.channel, interaction.guildId);
      }
      break;
    }

    case 'player_loop':
      q.looping = !q.looping;
      await updatePlayerMessage(interaction.channel, q, interaction.guildId, q.isPaused());
      break;

    case 'player_stop':
      await clearPlayerMessage(interaction.channel, interaction.guildId);
      q.stop();
      deleteQueue(interaction.guildId, q);
      await interaction.channel.send({ embeds: [infoEmbed('⏹️ Stopped~!', reply('stop'), 'error')] });
      break;
  }
}

// ── !play ─────────────────────────────────────────────────────────────────────

async function play(message, args) {
  if (!args.length) {
    return message.reply({ embeds: [errorEmbed('Missing Input', `Tell me what to play~! \`${guildSettings.get(message.guildId).prefix}play <song or URL>\``)] });
  }

  const voiceChannel = message.member?.voice?.channel;
  if (!voiceChannel) {
    return message.reply({ embeds: [errorEmbed('Not in Voice', reply('noVoice'))] });
  }

  const existing = getQueue(message.guildId);
  if (existing?.current && existing.voiceChannelId && existing.voiceChannelId !== voiceChannel.id) {
    return message.reply({ embeds: [errorEmbed('Busy', 'I\'m already playing in another voice channel~! Join me there 🎀')] });
  }

  lastTextChannels.set(message.guildId, message.channel.id);
  const { query, shouldShuffle } = extractShuffleFlag(args);

  // ── Radio/Mix ───────────────────────────────────────────────────────────────
  if (isRadioUrl(query)) {
    const cleanUrl = cleanRadioUrl(query);

    const msg = await message.reply({ embeds: [infoEmbed('🔍 Searching~!', 'Looking up the video... 🌸')] });
    try {
      const track = await resolveTrack(cleanUrl);
      track.requester = message.author.username;
      track.requesterId = message.author.id;
      const queue = await ensureQueue(message, voiceChannel);
      await queue.enqueue(track);

      const isNowPlaying = queue.current?.url === track.url;
      if (isNowPlaying) {
        await msg.delete().catch(() => {});
        await sendPlayerMessage(message.channel, queue, message.guildId);
      } else {
        await msg.edit({ embeds: [addedEmbed(track, queue.tracks.length)] });
      }
    } catch (err) {
      console.error('[play:radio]', err.message);
      msg.edit({ embeds: [errorEmbed('Couldn\'t Find It', 'I wasn\'t able to load that video~ 🥺')] }).catch(() => {});
    }
    return;
  }

  // ── Playlist ────────────────────────────────────────────────────────────────
  if (isPlaylistUrl(query)) {
    const msg = await message.reply({ embeds: [infoEmbed('🌸 Loading Playlist~!', reply('playlist'))] });
    try {
      const queue = await ensureQueue(message, voiceChannel);

      const { firstTrack, title, totalEstimate } = await resolvePlaylistLazy(
        query,
        shouldShuffle,
        batch => {
          batch.forEach(t => { t.requester = message.author.username; t.requesterId = message.author.id; });
          queue.enqueueMany(batch);
        }
      );

      firstTrack.requester = message.author.username;
      firstTrack.requesterId = message.author.id;
      await queue.enqueue(firstTrack);

      await msg.edit({ embeds: [playlistEmbed(title, firstTrack, totalEstimate, shouldShuffle)] });
      await sendPlayerMessage(message.channel, queue, message.guildId);
    } catch (err) {
      console.error('[play:playlist]', err.message);
      msg.edit({ embeds: [errorEmbed('Playlist Error', 'I couldn\'t load that playlist~ 🥺 Make sure it\'s public!')] }).catch(() => {});
    }
    return;
  }

  // ── Single track ─────────────────────────────────────────────────────────────
  const msg = await message.reply({ embeds: [infoEmbed('🔍 Searching~!', `Looking for \`${query}\`... 🌸`)] });
  try {
    const track = await resolveTrack(query);
    track.requester = message.author.username;
      track.requesterId = message.author.id;
    const queue = await ensureQueue(message, voiceChannel);
    await queue.enqueue(track);

    const isNowPlaying = queue.current?.url === track.url;
    if (isNowPlaying) {
      await msg.delete().catch(() => {});
      await sendPlayerMessage(message.channel, queue, message.guildId);
    } else {
      await msg.edit({ embeds: [addedEmbed(track, queue.tracks.length)] });
    }
  } catch (err) {
    console.error('[play]', err.message);
    // No se borra la cola: si ya sonaba música debe seguir funcionando.
    msg.edit({ embeds: [errorEmbed('Not Found', 'I couldn\'t find that song~ 🥺 Try a different search!')] }).catch(() => {});
  }
}

// ── !skip ─────────────────────────────────────────────────────────────────────

async function skip(message) {
  const q = getQueue(message.guildId);
  if (!q?.current) return message.reply({ embeds: [errorEmbed('Nothing to Skip', 'Nothing is playing right now~!')] });
  const guardMsg = voiceGuard(message.member, q);
  if (guardMsg) return message.reply({ embeds: [errorEmbed('Not in Voice', guardMsg)] });

  const vote = requestSkip(message.member, q, message.guild);
  if (!vote.skipped) {
    return message.reply({ embeds: [infoEmbed('🗳️ Vote counted~!', `Skip votes: **${vote.votes}/${vote.needed}** — need ${vote.needed - vote.votes} more~!`, 'warning')] });
  }
  return doSkip(message, q);
}

async function doSkip(message, q) {
  const nextTrack = await skipAndWait(q);

  await message.reply({ embeds: [infoEmbed('⏭️ Skipped~!', reply('skip'), 'warning')] });

  if (nextTrack) {
    await sendPlayerMessage(message.channel, q, message.guildId);
  } else {
    await clearPlayerMessage(message.channel, message.guildId);
  }
}

// ── !forceskip ────────────────────────────────────────────────────────────────

async function forceSkip(message) {
  const q = getQueue(message.guildId);
  if (!q?.current) return message.reply({ embeds: [errorEmbed('Nothing to Skip', 'Nothing is playing right now~!')] });
  const deny = controlGuard(message.member, q, message.guild);
  if (deny) return message.reply({ embeds: [denyEmbed(deny)] });
  return doSkip(message, q);
}

// ── !stop ─────────────────────────────────────────────────────────────────────

async function stop(message) {
  const q = getQueue(message.guildId);
  if (!q) return message.reply({ embeds: [errorEmbed('Nothing Playing', 'Nothing is playing right now~!')] });
  const deny = controlGuard(message.member, q, message.guild);
  if (deny) return message.reply({ embeds: [denyEmbed(deny)] });
  await clearPlayerMessage(message.channel, message.guildId);
  q.stop();
  deleteQueue(message.guildId, q);
  return message.reply({ embeds: [infoEmbed('⏹️ Stopped~!', reply('stop'), 'error')] });
}

// ── !pause ────────────────────────────────────────────────────────────────────

async function pause(message) {
  const q = getQueue(message.guildId);
  if (!q?.isPlaying()) return message.reply({ embeds: [errorEmbed('Not Playing', 'Nothing is playing right now~!')] });
  const deny = controlGuard(message.member, q, message.guild);
  if (deny) return message.reply({ embeds: [denyEmbed(deny)] });
  q.pause();
  await updatePlayerMessage(message.channel, q, message.guildId, true);
  return message.reply({ embeds: [infoEmbed('⏸️ Paused~!', reply('pause'), 'warning')] });
}

// ── !resume ───────────────────────────────────────────────────────────────────

async function resume(message) {
  const q = getQueue(message.guildId);
  if (!q?.isPaused()) return message.reply({ embeds: [errorEmbed('Not Paused', 'Playback isn\'t paused~!')] });
  const deny = controlGuard(message.member, q, message.guild);
  if (deny) return message.reply({ embeds: [denyEmbed(deny)] });
  q.resume();
  await updatePlayerMessage(message.channel, q, message.guildId, false);
  return message.reply({ embeds: [infoEmbed('▶️ Resumed~!', reply('resume'), 'success')] });
}

// ── !queue ────────────────────────────────────────────────────────────────────

function showQueue(message) {
  const q = getQueue(message.guildId);
  if (!q?.current) return message.reply({ embeds: [infoEmbed('📋 Queue', reply('queueEmpty'), 'warning')] });
  return message.reply({ embeds: [queueEmbed(q)] });
}

// ── !loop ─────────────────────────────────────────────────────────────────────

async function loop(message) {
  const q = getQueue(message.guildId);
  if (!q?.current) return message.reply({ embeds: [errorEmbed('Nothing Playing', 'Nothing is playing to loop~!')] });
  const deny = controlGuard(message.member, q, message.guild);
  if (deny) return message.reply({ embeds: [denyEmbed(deny)] });
  q.looping = !q.looping;
  await updatePlayerMessage(message.channel, q, message.guildId, q.isPaused());
  return message.reply({
    embeds: [infoEmbed(
      q.looping ? '🔁 Loop ON~! 💕' : '🔁 Loop OFF~',
      q.looping ? 'Looping this song~! 🌸' : 'Loop disabled~!',
      q.looping ? 'success' : 'warning'
    )],
  });
}

// ── !shuffle ────────────────────────────────────────────────────────────────

function shuffle(message) {
  const q = getQueue(message.guildId);
  if (!q?.tracks?.length || q.tracks.length < 2) {
    return message.reply({ embeds: [errorEmbed('Not Enough Songs', 'I need at least 2 songs in the queue to shuffle~! 🥺')] });
  }
  const deny = controlGuard(message.member, q, message.guild);
  if (deny) return message.reply({ embeds: [denyEmbed(deny)] });
  q.shuffle(shuffleArray);
  return message.reply({ embeds: [infoEmbed('🔀 Shuffled~!', `Mixed up ${q.tracks.length} songs in the queue~! 💕`, 'success')] });
}

// ── !np ───────────────────────────────────────────────────────────────────────

function nowPlaying(message) {
  const q = getQueue(message.guildId);
  if (!q?.current) return message.reply({ embeds: [errorEmbed('Nothing Playing', 'Nothing is playing right now~! 🥺')] });
  return message.reply({ embeds: [nowPlayingEmbed(q.current, q)], components: [playerButtons(q.isPaused(), q.looping)] });
}

// ── !volume ───────────────────────────────────────────────────────────────────

async function volume(message, args) {
  const q = getQueue(message.guildId);
  const settings = guildSettings.get(message.guildId);
  if (!args.length) {
    const current = q?.volume ?? settings.volume;
    return message.reply({ embeds: [infoEmbed('🔊 Volume', `Volume is at **${current}%**~ (0-200)`)] });
  }
  const value = Number.parseInt(args[0], 10);
  if (!Number.isFinite(value) || value < 0 || value > 200) {
    return message.reply({ embeds: [errorEmbed('Invalid Volume', `Use a number from 0 to 200~! \`${settings.prefix}volume 80\``)] });
  }
  if (q) {
    const deny = controlGuard(message.member, q, message.guild);
    if (deny) return message.reply({ embeds: [denyEmbed(deny)] });
    q.setVolume(value);
  } else if (settings.djRoleId && !isDJ(message.member, settings)) {
    return message.reply({ embeds: [errorEmbed('DJ Only', `Only DJs can do that~! 🎧 (rol <@&${settings.djRoleId}>)`)] });
  }
  guildSettings.set(message.guildId, { volume: value });
  const icon = value === 0 ? '🔇' : value < 50 ? '🔈' : value <= 100 ? '🔉' : '🔊';
  return message.reply({ embeds: [infoEmbed(`${icon} Volume ${value}%`, q?.current ? 'Hai~! Adjusting the volume~ 🎚️' : 'Saved for the next songs~! 🌸', 'success')] });
}

// ── !seek / !replay ───────────────────────────────────────────────────────────

async function seekTo(message, q, target) {
  q.restartAt(target);
  await updatePlayerMessage(message.channel, q, message.guildId, q.isPaused());
}

async function seek(message, args) {
  const q = getQueue(message.guildId);
  const { prefix } = guildSettings.get(message.guildId);
  if (!q?.current) return message.reply({ embeds: [errorEmbed('Nothing Playing', 'Nothing is playing right now~! 🥺')] });
  const deny = controlGuard(message.member, q, message.guild, { ownTrack: q.current });
  if (deny) return message.reply({ embeds: [denyEmbed(deny)] });

  const parsed = parseSeek(args[0]);
  if (!parsed) {
    return message.reply({ embeds: [errorEmbed('Invalid Time', `Try \`${prefix}seek 1:30\`, \`${prefix}seek 90\` or \`${prefix}seek +15\`~!`)] });
  }
  const total = q.current.durationSec || 0;
  if (!total) return message.reply({ embeds: [errorEmbed('Can\'t Seek', 'I can\'t seek in this one (live or unknown length)~ 🥺')] });

  let target = parsed.relative ? q.positionSec + parsed.seconds : parsed.seconds;
  target = Math.max(0, Math.floor(target));
  if (target >= total) {
    return message.reply({ embeds: [errorEmbed('Too Far', `This song is only \`${formatClock(total)}\` long~!`)] });
  }
  await seekTo(message, q, target);
  return message.reply({ embeds: [infoEmbed('⏩ Seeked~!', `Jumping to \`${formatClock(target)} / ${formatClock(total)}\`~ 🎵`, 'success')] });
}

async function replay(message) {
  const q = getQueue(message.guildId);
  if (!q?.current) return message.reply({ embeds: [errorEmbed('Nothing Playing', 'Nothing is playing right now~! 🥺')] });
  const deny = controlGuard(message.member, q, message.guild, { ownTrack: q.current });
  if (deny) return message.reply({ embeds: [denyEmbed(deny)] });
  await seekTo(message, q, 0);
  return message.reply({ embeds: [infoEmbed('⏮️ From the top~!', 'Playing it again from the start~! 🌸', 'success')] });
}

// ── !remove / !move / !clear ─────────────────────────────────────────────────

function parsePosition(arg) {
  const n = Number.parseInt(arg, 10);
  return Number.isFinite(n) && String(n) === String(arg).trim() ? n : null;
}

function remove(message, args) {
  const q = getQueue(message.guildId);
  const { prefix } = guildSettings.get(message.guildId);
  if (!q?.tracks.length) return message.reply({ embeds: [errorEmbed('Queue Empty', reply('queueEmpty'))] });
  const pos = parsePosition(args[0]);
  if (pos === null || pos < 1 || pos > q.tracks.length) {
    return message.reply({ embeds: [errorEmbed('Invalid Position', `Use a number from 1 to ${q.tracks.length} (see \`${prefix}queue\`)~!`)] });
  }
  const deny = controlGuard(message.member, q, message.guild, { ownTrack: q.tracks[pos - 1] });
  if (deny) return message.reply({ embeds: [denyEmbed(deny)] });
  const track = q.remove(pos);
  return message.reply({ embeds: [infoEmbed('🗑️ Removed~!', `[${linkText(track.title)}](${track.url}) is out of the queue~`, 'warning')] });
}

function move(message, args) {
  const q = getQueue(message.guildId);
  const { prefix } = guildSettings.get(message.guildId);
  if (!q?.tracks.length || q.tracks.length < 2) {
    return message.reply({ embeds: [errorEmbed('Not Enough Songs', 'I need at least 2 songs in the queue to move them~! 🥺')] });
  }
  const from = parsePosition(args[0]);
  const to   = parsePosition(args[1]);
  const n = q.tracks.length;
  if (from === null || to === null || from < 1 || to < 1 || from > n || to > n) {
    return message.reply({ embeds: [errorEmbed('Invalid Position', `Use \`${prefix}move <from> <to>\` with numbers from 1 to ${n}~!`)] });
  }
  const deny = controlGuard(message.member, q, message.guild);
  if (deny) return message.reply({ embeds: [denyEmbed(deny)] });
  const track = q.move(from, to);
  return message.reply({ embeds: [infoEmbed('↕️ Moved~!', `[${linkText(track.title)}](${track.url}) is now **#${to}**~`, 'success')] });
}

function clear(message) {
  const q = getQueue(message.guildId);
  if (!q?.tracks.length) return message.reply({ embeds: [errorEmbed('Queue Empty', reply('queueEmpty'))] });
  const deny = controlGuard(message.member, q, message.guild);
  if (deny) return message.reply({ embeds: [denyEmbed(deny)] });
  const count = q.clear();
  return message.reply({ embeds: [infoEmbed('🧹 Queue Cleared~!', `Removed ${count} song${count !== 1 ? 's' : ''}~ The current one keeps playing! 🎵`, 'warning')] });
}

// ── Ajustes del servidor: !prefix, !dj, !voteskip ─────────────────────────────

const ADMIN_ONLY = errorEmbed('Admins Only', 'You need the **Manage Server** permission for that~! 🛡️');

function prefixCmd(message, args) {
  const { prefix } = guildSettings.get(message.guildId);
  if (!args.length) {
    return message.reply({ embeds: [infoEmbed('⌨️ Prefix', `My prefix here is \`${prefix}\`~ Change it with \`${prefix}prefix <new>\``)] });
  }
  if (!isAdmin(message.member)) return message.reply({ embeds: [ADMIN_ONLY] });
  const next = args[0];
  if (args.length > 1 || next.length > 5 || /[\s`]/.test(next)) {
    return message.reply({ embeds: [errorEmbed('Invalid Prefix', 'Use 1 to 5 characters, without spaces or backticks~!')] });
  }
  guildSettings.set(message.guildId, { prefix: next });
  return message.reply({ embeds: [infoEmbed('⌨️ Prefix Changed~!', `From now on use \`${next}play\`, \`${next}help\`... 🌸`, 'success')] });
}

function dj(message, args) {
  const settings = guildSettings.get(message.guildId);
  if (!args.length) {
    return message.reply({ embeds: [infoEmbed('🎧 DJ Role', settings.djRoleId
      ? `DJ role: <@&${settings.djRoleId}>. Only DJs (and admins) can use stop, volume, seek, move, clear...\nTurn it off with \`${settings.prefix}dj off\``
      : `No DJ role: everyone in my voice channel can control the music~\nSet one with \`${settings.prefix}dj @role\``)] });
  }
  if (!isAdmin(message.member)) return message.reply({ embeds: [ADMIN_ONLY] });
  if (/^(off|none|no)$/i.test(args[0])) {
    guildSettings.set(message.guildId, { djRoleId: null });
    return message.reply({ embeds: [infoEmbed('🎧 DJ Role Off', 'Everyone in my voice channel can control the music again~! 💕', 'success')] });
  }
  const id = message.mentions?.roles?.first()?.id ?? args[0].replace(/\D/g, '');
  const role = id && message.guild.roles.cache.get(id);
  if (!role) return message.reply({ embeds: [errorEmbed('Role Not Found', `Mention a role~! \`${settings.prefix}dj @DJ\``)] });
  guildSettings.set(message.guildId, { djRoleId: role.id });
  return message.reply({ embeds: [infoEmbed('🎧 DJ Role Set~!', `<@&${role.id}> can now control the music~ 🎶`, 'success')] });
}

function voteskip(message, args) {
  const settings = guildSettings.get(message.guildId);
  if (!args.length) {
    return message.reply({ embeds: [infoEmbed('🗳️ Vote Skip', settings.voteSkip
      ? `ON: with 3+ listeners, \`${settings.prefix}skip\` needs half of them~ DJs and whoever asked for the song skip directly.`
      : 'OFF: anyone in my voice channel can skip~')] });
  }
  if (!isDJ(message.member, settings)) return message.reply({ embeds: [ADMIN_ONLY] });
  const on = /^(on|si|sí|yes|true|1)$/i.test(args[0]);
  const off = /^(off|no|false|0)$/i.test(args[0]);
  if (!on && !off) return message.reply({ embeds: [errorEmbed('On or Off?', `\`${settings.prefix}voteskip on\` or \`${settings.prefix}voteskip off\`~`)] });
  guildSettings.set(message.guildId, { voteSkip: on });
  return message.reply({ embeds: [infoEmbed(`🗳️ Vote Skip ${on ? 'ON' : 'OFF'}`, on ? 'Skips now need votes when 3+ people are listening~' : 'Anyone can skip now~', 'success')] });
}

// ── !help ─────────────────────────────────────────────────────────────────────

const HELP_PAGES = {
  home:   { label: 'Home',   emoji: '🌸' },
  music:  { label: 'Music',  emoji: '🎵' },
  queue:  { label: 'Queue',  emoji: '📋' },
  games:  { label: 'Games',  emoji: '🎮' },
  server: { label: 'Server', emoji: '⚙️' },
};

function helpLines(page, p) {
  const c = (cmd, desc) => `\`${p}${cmd}\` — ${desc}`;
  switch (page) {
    case 'music': return [
      c('play <song / URL / playlist>', 'play or add to the queue (`shuffle` to mix a playlist)'),
      c('pause', 'pause') , c('resume', 'resume'),
      c('skip', 'skip (with 3+ listeners, needs half of the votes)'),
      c('forceskip', 'skip without voting (DJ)'),
      c('stop', 'stop, clear the queue and leave'),
      c('np', 'now playing with buttons'),
      c('volume [0-200]', 'show or set the volume'),
      c('seek <1:30 | 90 | +15 | -10>', 'jump in the song'),
      c('replay', 'restart the song'),
      c('loop', 'loop the current song'),
    ];
    case 'queue': return [
      c('queue', 'show the queue'),
      c('shuffle', 'shuffle it'),
      c('remove <n>', 'remove song #n'),
      c('move <from> <to>', 'move a song'),
      c('clear', 'empty the queue (the current song keeps playing)'),
    ];
    case 'games': return [
      c('freegames', 'free games on Epic, Steam & more'),
      c('deals', 'top 10 game deals right now'),
    ];
    case 'server': return [
      c('prefix [new]', 'show or change my prefix (admins)'),
      c('dj [@role | off]', 'DJ role: only DJs control stop, volume, seek... (admins)'),
      c('voteskip [on | off]', 'turn vote skip on or off (DJs)'),
    ];
    default: return [
      'Hai~! Here\'s everything I can do for you! 💕',
      '',
      `Use my prefix \`${p}\` or the slash commands: type \`/\` and pick me~ ✨`,
      '',
      '🎵 **Music** — play, skip, volume, seek...',
      '📋 **Queue** — see, move and clean up the queue',
      '🎮 **Games** — free games and deals',
      '⚙️ **Server** — prefix, DJ role and vote skip',
    ];
  }
}

function helpEmbed(page, prefix) {
  const info = HELP_PAGES[page] ?? HELP_PAGES.home;
  return new EmbedBuilder()
    .setColor(COLORS.primary)
    .setAuthor({ name: `🌸 Ayame — ${page === 'home' ? 'Commands' : info.label}` })
    .setDescription(helpLines(page, prefix).join('\n'))
    .setFooter({ text: 'You can also use the buttons on the player! 🎀' });
}

function helpButtons(active) {
  return new ActionRowBuilder().addComponents(
    Object.entries(HELP_PAGES).map(([id, { label, emoji }]) => new ButtonBuilder()
      .setCustomId(`help_${id}`)
      .setLabel(label)
      .setEmoji(emoji)
      .setStyle(id === active ? ButtonStyle.Primary : ButtonStyle.Secondary)),
  );
}

function help(message) {
  const { prefix } = guildSettings.get(message.guildId);
  return message.reply({ embeds: [helpEmbed('home', prefix)], components: [helpButtons('home')] });
}

/** Botones de la ayuda: cambian de página en el mismo mensaje. */
async function handleHelpButton(interaction) {
  const page = interaction.customId.slice('help_'.length);
  const { prefix } = guildSettings.get(interaction.guildId);
  return interaction.update({ embeds: [helpEmbed(page, prefix)], components: [helpButtons(page)] });
}

module.exports = {
  play, skip, forceSkip, stop, pause, resume, showQueue, loop, shuffle, nowPlaying, help,
  volume, seek, replay, remove, move, clear, prefixCmd, dj, voteskip,
  handleButton, handleHelpButton, helpEmbed, getQueue, allQueues, getLastTextChannelId,
};
