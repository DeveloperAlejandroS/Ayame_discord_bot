'use strict';

const { EmbedBuilder, InteractionType }       = require('discord.js');
const { VoiceConnectionStatus }               = require('@discordjs/voice');
const MusicQueue                              = require('./MusicQueue');
const { resolveTrack, resolvePlaylistLazy, isPlaylistUrl, isRadioUrl, extractShuffleFlag, shuffle: shuffleArray } = require('./resolver');
const { reply, COLORS }                       = require('./personality');
const {
  nowPlayingEmbed, pausedEmbed, addedEmbed,
  playlistEmbed, queueEmbed, errorEmbed,
  infoEmbed, playerButtons, safeThumb,
} = require('./ui');

/** @type {Map<string, MusicQueue>} guildId → MusicQueue */
const queues = new Map();

/** @type {Map<string, { messageId: string, channelId: string }>} guildId → active player message */
const playerMessages = new Map();

function getQueue(guildId)    { return queues.get(guildId) ?? null; }
function deleteQueue(guildId) { queues.delete(guildId); playerMessages.delete(guildId); }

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
    queue = new MusicQueue(message.channel, () => deleteQueue(message.guildId));
    queues.set(message.guildId, queue);
    await queue.connect(voiceChannel);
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
    const embed   = paused ? pausedEmbed(queue.current) : nowPlayingEmbed(queue.current, queue);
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
    return interaction.reply({ embeds: [errorEmbed('Nothing Playing', 'There\'s nothing playing right now~! 🥺')], ephemeral: true });
  }

  // Only the person in voice can control
  const member = await interaction.guild.members.fetch(interaction.user.id);
  if (!member.voice?.channel) {
    return interaction.reply({ embeds: [errorEmbed('Not in Voice', 'Join a voice channel to control playback~! 🎀')], ephemeral: true });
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
      const skippedTitle = q.current.title;
      const nextTrack = await new Promise(resolve => {
        const timer = setTimeout(() => resolve(null), 5000);
        q.once('trackStart', track => { clearTimeout(timer); resolve(track); });
        q.skip();
      });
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
      deleteQueue(interaction.guildId);
      await interaction.channel.send({ embeds: [infoEmbed('⏹️ Stopped~!', reply('stop'), 'error')] });
      break;
  }
}

// ── !play ─────────────────────────────────────────────────────────────────────

async function play(message, args) {
  if (!args.length) {
    return message.reply({ embeds: [errorEmbed('Missing Input', 'Tell me what to play~! `!play <song or URL>`')] });
  }

  const voiceChannel = message.member?.voice?.channel;
  if (!voiceChannel) {
    return message.reply({ embeds: [errorEmbed('Not in Voice', reply('noVoice'))] });
  }

  const { query, shouldShuffle } = extractShuffleFlag(args);

  // ── Radio/Mix ───────────────────────────────────────────────────────────────
  if (isRadioUrl(query)) {
    const cleanUrl = query
      .replace(/[?&]list=[^&]*/g, '')
      .replace(/[?&]start_radio=[^&]*/g, '')
      .replace(/&&+/, '&')
      .replace(/[?&]$/, '');

    const msg = await message.reply({ embeds: [infoEmbed('🔍 Searching~!', 'Looking up the video... 🌸')] });
    try {
      const track = await resolveTrack(cleanUrl);
      track.requester = message.author.username;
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
      msg.edit({ embeds: [errorEmbed('Couldn\'t Find It', 'I wasn\'t able to load that video~ 🥺')] });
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
          batch.forEach(t => { t.requester = message.author.username; });
          queue.enqueueMany(batch);
        }
      );

      firstTrack.requester = message.author.username;
      await queue.enqueue(firstTrack);

      await msg.edit({ embeds: [playlistEmbed(title, firstTrack, totalEstimate, shouldShuffle)] });
      await sendPlayerMessage(message.channel, queue, message.guildId);
    } catch (err) {
      console.error('[play:playlist]', err.message);
      msg.edit({ embeds: [errorEmbed('Playlist Error', 'I couldn\'t load that playlist~ 🥺 Make sure it\'s public!')] });
    }
    return;
  }

  // ── Single track ─────────────────────────────────────────────────────────────
  const msg = await message.reply({ embeds: [infoEmbed('🔍 Searching~!', `Looking for \`${query}\`... 🌸`)] });
  try {
    const track = await resolveTrack(query);
    track.requester = message.author.username;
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
    deleteQueue(message.guildId);
    msg.edit({ embeds: [errorEmbed('Not Found', 'I couldn\'t find that song~ 🥺 Try a different search!')] });
  }
}

// ── !skip ─────────────────────────────────────────────────────────────────────

async function skip(message) {
  const q = getQueue(message.guildId);
  if (!q?.current) return message.reply({ embeds: [errorEmbed('Nothing to Skip', 'Nothing is playing right now~!')] });

  const nextTrack = await new Promise(resolve => {
    const timer = setTimeout(() => resolve(null), 5000);
    q.once('trackStart', track => { clearTimeout(timer); resolve(track); });
    q.skip();
  });

  await message.reply({ embeds: [infoEmbed('⏭️ Skipped~!', reply('skip'), 'warning')] });

  if (nextTrack) {
    await sendPlayerMessage(message.channel, q, message.guildId);
  } else {
    await clearPlayerMessage(message.channel, message.guildId);
  }
}

// ── !stop ─────────────────────────────────────────────────────────────────────

async function stop(message) {
  const q = getQueue(message.guildId);
  if (!q) return message.reply({ embeds: [errorEmbed('Nothing Playing', 'Nothing is playing right now~!')] });
  await clearPlayerMessage(message.channel, message.guildId);
  q.stop();
  deleteQueue(message.guildId);
  message.reply({ embeds: [infoEmbed('⏹️ Stopped~!', reply('stop'), 'error')] });
}

// ── !pause ────────────────────────────────────────────────────────────────────

async function pause(message) {
  const q = getQueue(message.guildId);
  if (!q?.isPlaying()) return message.reply({ embeds: [errorEmbed('Not Playing', 'Nothing is playing right now~!')] });
  q.pause();
  await updatePlayerMessage(message.channel, q, message.guildId, true);
  message.reply({ embeds: [infoEmbed('⏸️ Paused~!', reply('pause'), 'warning')] });
}

// ── !resume ───────────────────────────────────────────────────────────────────

async function resume(message) {
  const q = getQueue(message.guildId);
  if (!q?.isPaused()) return message.reply({ embeds: [errorEmbed('Not Paused', 'Playback isn\'t paused~!')] });
  q.resume();
  await updatePlayerMessage(message.channel, q, message.guildId, false);
  message.reply({ embeds: [infoEmbed('▶️ Resumed~!', reply('resume'), 'success')] });
}

// ── !queue ────────────────────────────────────────────────────────────────────

function showQueue(message) {
  const q = getQueue(message.guildId);
  if (!q?.current) return message.reply({ embeds: [infoEmbed('📋 Queue', reply('queueEmpty'), 'warning')] });
  message.reply({ embeds: [queueEmbed(q)] });
}

// ── !loop ─────────────────────────────────────────────────────────────────────

async function loop(message) {
  const q = getQueue(message.guildId);
  if (!q?.current) return message.reply({ embeds: [errorEmbed('Nothing Playing', 'Nothing is playing to loop~!')] });
  q.looping = !q.looping;
  await updatePlayerMessage(message.channel, q, message.guildId, q.isPaused());
  message.reply({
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
  shuffleArray(q.tracks);
  message.reply({ embeds: [infoEmbed('🔀 Shuffled~!', `Mixed up ${q.tracks.length} songs in the queue~! 💕`, 'success')] });
}

// ── !np ───────────────────────────────────────────────────────────────────────

function nowPlaying(message) {
  const q = getQueue(message.guildId);
  if (!q?.current) return message.reply({ embeds: [errorEmbed('Nothing Playing', 'Nothing is playing right now~! 🥺')] });
  message.reply({ embeds: [nowPlayingEmbed(q.current, q)], components: [playerButtons(q.isPaused(), q.looping)] });
}

// ── !help ─────────────────────────────────────────────────────────────────────

function help(message) {
  message.reply({
    embeds: [
      new EmbedBuilder()
        .setColor(COLORS.primary)
        .setAuthor({ name: '🌸 Ayame — Commands' })
        .setDescription('Hai~! Here\'s everything I can do for you! 💕')
        .addFields(
          { name: '`!play <song / URL / playlist>`', value: 'Play a song or entire playlist 🎵' },
          { name: '`!play <playlist URL> shuffle`',  value: 'Shuffle a playlist 🔀' },
          { name: '`!skip`',    value: 'Skip the current song ⏭️' },
          { name: '`!stop`',    value: 'Stop and leave the channel ⏹️' },
          { name: '`!pause`',   value: 'Pause playback ⏸️' },
          { name: '`!resume`',  value: 'Resume playback ▶️' },
          { name: '`!queue`',   value: 'Show the current queue 📋' },
          { name: '`!loop`',    value: 'Toggle song loop 🔁' },
          { name: '`!shuffle`', value: 'Shuffle the songs in the queue 🔀' },
          { name: '`!np`',      value: 'Show now playing with controls 🎶' },
          { name: '`!freegames`',  value: 'Show free games on Epic & more 🆓' },
          { name: '`!deals`',      value: 'Show top 10 game deals right now 🔥' },
        )
        .setFooter({ text: 'You can also use the buttons on the player! 🎀' }),
    ],
  });
}

module.exports = { play, skip, stop, pause, resume, showQueue, loop, shuffle, nowPlaying, help, handleButton, getQueue };
