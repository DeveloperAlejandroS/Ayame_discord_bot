'use strict';

const { EmbedBuilder, MessageFlags }          = require('discord.js');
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
  infoEmbed, playerButtons,
} = require('./ui');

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
    return interaction.reply({ embeds: [errorEmbed('Nothing Playing', 'There\'s nothing playing right now~! 🥺')], flags: MessageFlags.Ephemeral });
  }

  // Solo quien está en el mismo canal de voz que el bot puede controlar
  const member = await interaction.guild.members.fetch(interaction.user.id);
  const guardMsg = voiceGuard(member, q);
  if (guardMsg) {
    return interaction.reply({ embeds: [errorEmbed('Not in Voice', guardMsg)], flags: MessageFlags.Ephemeral });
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
    return message.reply({ embeds: [errorEmbed('Missing Input', 'Tell me what to play~! `!play <song or URL>`')] });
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
      msg.edit({ embeds: [errorEmbed('Playlist Error', 'I couldn\'t load that playlist~ 🥺 Make sure it\'s public!')] }).catch(() => {});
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

  const nextTrack = await skipAndWait(q);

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
  const guardMsg = voiceGuard(message.member, q);
  if (guardMsg) return message.reply({ embeds: [errorEmbed('Not in Voice', guardMsg)] });
  await clearPlayerMessage(message.channel, message.guildId);
  q.stop();
  deleteQueue(message.guildId, q);
  return message.reply({ embeds: [infoEmbed('⏹️ Stopped~!', reply('stop'), 'error')] });
}

// ── !pause ────────────────────────────────────────────────────────────────────

async function pause(message) {
  const q = getQueue(message.guildId);
  if (!q?.isPlaying()) return message.reply({ embeds: [errorEmbed('Not Playing', 'Nothing is playing right now~!')] });
  const guardMsg = voiceGuard(message.member, q);
  if (guardMsg) return message.reply({ embeds: [errorEmbed('Not in Voice', guardMsg)] });
  q.pause();
  await updatePlayerMessage(message.channel, q, message.guildId, true);
  return message.reply({ embeds: [infoEmbed('⏸️ Paused~!', reply('pause'), 'warning')] });
}

// ── !resume ───────────────────────────────────────────────────────────────────

async function resume(message) {
  const q = getQueue(message.guildId);
  if (!q?.isPaused()) return message.reply({ embeds: [errorEmbed('Not Paused', 'Playback isn\'t paused~!')] });
  const guardMsg = voiceGuard(message.member, q);
  if (guardMsg) return message.reply({ embeds: [errorEmbed('Not in Voice', guardMsg)] });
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
  const guardMsg = voiceGuard(message.member, q);
  if (guardMsg) return message.reply({ embeds: [errorEmbed('Not in Voice', guardMsg)] });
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
  const guardMsg = voiceGuard(message.member, q);
  if (guardMsg) return message.reply({ embeds: [errorEmbed('Not in Voice', guardMsg)] });
  q.shuffle(shuffleArray);
  return message.reply({ embeds: [infoEmbed('🔀 Shuffled~!', `Mixed up ${q.tracks.length} songs in the queue~! 💕`, 'success')] });
}

// ── !np ───────────────────────────────────────────────────────────────────────

function nowPlaying(message) {
  const q = getQueue(message.guildId);
  if (!q?.current) return message.reply({ embeds: [errorEmbed('Nothing Playing', 'Nothing is playing right now~! 🥺')] });
  return message.reply({ embeds: [nowPlayingEmbed(q.current, q)], components: [playerButtons(q.isPaused(), q.looping)] });
}

// ── !help ─────────────────────────────────────────────────────────────────────

function help(message) {
  return message.reply({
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

module.exports = {
  play, skip, stop, pause, resume, showQueue, loop, shuffle, nowPlaying, help,
  handleButton, getQueue, allQueues, getLastTextChannelId,
};
