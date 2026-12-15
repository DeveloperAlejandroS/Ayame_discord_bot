'use strict';

const { EmbedBuilder, MessageFlags, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const { VoiceConnectionStatus }               = require('@discordjs/voice');
const MusicQueue                              = require('./MusicQueue');
const {
  resolveTrack, resolvePlaylistLazy, isPlaylistUrl, isRadioUrl, cleanRadioUrl, YT_URL_REGEX,
  extractShuffleFlag, shuffle: shuffleArray,
  isSoundCloudSet, fetchSoundCloudSet, resolveListLazy,
} = require('./resolver');
const { isSpotifyUrl, getSpotify, SpotifyError } = require('./spotify');
const { searchTracks }                        = require('./resolver');
const { reply, COLORS }                       = require('./personality');
const {
  nowPlayingEmbed, pausedEmbed, addedEmbed,
  playlistEmbed, queueEmbed, errorEmbed,
  infoEmbed, playerButtons, linkText, loopModeOf,
} = require('./ui');
const { guildSettings, queueStore, playlists } = require('./settings');
const { PlaylistError }                       = require('./playlists');
const { FILTERS, getFilter }                  = require('./filters');
const { findLyrics, splitLyrics }             = require('./lyrics');
const { getAlerts }                           = require('./alerts');
const { isAdmin, isDJ, canControl, listenersOf, votesNeeded } = require('./permissions');
const { parseSeek, formatClock, parseDuration } = require('./timeutil');
const { config }                              = require('./config');
const cardMessages                            = require('./cardMessages');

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
    const settings = guildSettings.get(message.guildId);
    queue.volume   = settings.volume;
    queue.autoplay = settings.autoplay;
    queue.stay247  = !!settings.stay247;
    queue.sponsorBlock = settings.sponsorBlock !== false;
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
 * Contenido del mensaje del reproductor: la tarjeta dibujada si está activa
 * (y no falla) o el embed de siempre.
 */
async function playerPayload(queue, paused) {
  const loop = loopModeOf(queue);
  const components = playerButtons(paused, loop);
  const file = await cardMessages.nowPlayingFile(queue, paused, loop);
  if (file) return { content: null, embeds: [], files: [file], attachments: [], components };
  const embed = paused ? pausedEmbed(queue.current, queue) : nowPlayingEmbed(queue.current, queue);
  return { embeds: [embed], files: [], attachments: [], components };
}

// Las ediciones del mismo mensaje van en fila: dos a la vez se pisarían.
const playerChains = new Map(); // guildId → Promise
function inPlayerChain(guildId, fn) {
  const next = (playerChains.get(guildId) ?? Promise.resolve()).then(fn, fn).catch(() => {});
  playerChains.set(guildId, next);
  return next;
}

// Con tarjetas, la barra de progreso se redibuja cada `cards.refreshSec`
// segundos y al empezar cada canción.
const playerTimers = new Map(); // guildId → { timer, queue, onStart }
function startPlayerRefresh(channel, queue, guildId) {
  if (!cardMessages.enabled()) return;
  const cur = playerTimers.get(guildId);
  if (cur?.queue === queue) return;
  stopPlayerRefresh(guildId);
  const tick = async () => {
    const existing = playerMessages.get(guildId);
    if (!existing || !queue.current) return;
    if (queue.isPaused()) return; // en pausa la imagen no cambia
    // con charla debajo, se baja solo si ya hay varios mensajes tapándolo
    if (config.cards.stickyPlayer && playerIsBuried(channel, existing.messageId)) {
      const after = await channel.messages.fetch({ after: existing.messageId, limit: 3 }).catch(() => null);
      if (after && after.size >= 3) return sendPlayerMessage(channel, queue, guildId);
    }
    updatePlayerMessage(channel, queue, guildId, false);
  };
  const onStart = () => setTimeout(tick, 1500); // da tiempo a que empiece el audio
  queue.on('trackStart', onStart);
  const timer = setInterval(tick, config.cards.refreshSec * 1000);
  timer.unref?.();
  playerTimers.set(guildId, { timer, queue, onStart });
}
function stopPlayerRefresh(guildId) {
  const cur = playerTimers.get(guildId);
  if (!cur) return;
  clearInterval(cur.timer);
  cur.queue.off('trackStart', cur.onStart);
  playerTimers.delete(guildId);
}

const REPOST_MIN_MS = 5000; // no reenviar el reproductor más de 1 vez cada 5 s
const lastRepost = new Map(); // guildId → ms

/** ¿Hay mensajes en el canal por debajo del reproductor? */
function playerIsBuried(channel, messageId) {
  return !!channel.lastMessageId && channel.lastMessageId !== messageId;
}

/**
 * Send (or update) the persistent Now Playing message with buttons.
 * Stores reference so it can be updated on skip/pause/etc.
 * Si quedó enterrado bajo otros mensajes, lo borra y lo vuelve a mandar abajo
 * (como mucho una vez cada 5 s; si no, solo lo edita).
 */
function sendPlayerMessage(channel, queue, guildId) {
  return inPlayerChain(guildId, async () => {
    if (!queue.current) return;
    const payload = await playerPayload(queue, false);
    const existing = playerMessages.get(guildId);
    if (existing) {
      const canRepost = config.cards.stickyPlayer &&
        Date.now() - (lastRepost.get(guildId) ?? 0) >= REPOST_MIN_MS;
      try {
        const msg = await channel.messages.fetch(existing.messageId);
        if (canRepost && playerIsBuried(channel, existing.messageId)) {
          await msg.delete().catch(() => {});
          lastRepost.set(guildId, Date.now());
        } else {
          await msg.edit(payload);
          startPlayerRefresh(channel, queue, guildId);
          return;
        }
      } catch { /* message deleted — send new one */ }
    }
    const { attachments, ...fresh } = payload;
    const sent = await channel.send(fresh);
    playerMessages.set(guildId, { messageId: sent.id, channelId: channel.id });
    startPlayerRefresh(channel, queue, guildId);
  });
}

/**
 * Aviso de canción añadida: tarjeta pequeña (o el embed), el reproductor baja
 * debajo de ella y el aviso se borra solo pasados `cards.addedTtlSec` segundos.
 */
async function announceAdded(msg, track, queue, guildId) {
  const position = queue.tracks.length;
  const file = await cardMessages.addedFile(track, position);
  await msg.edit(file
    ? { content: null, embeds: [], files: [file], attachments: [] }
    : { embeds: [addedEmbed(track, position)] }).catch(() => {});
  if (!playerMessages.has(guildId)) return;
  await sendPlayerMessage(msg.channel, queue, guildId);
  const ttl = config.cards.addedTtlSec;
  if (ttl > 0) {
    const t = setTimeout(() => msg.delete().catch(() => {}), ttl * 1000);
    t.unref?.();
  }
}

function updatePlayerMessage(channel, queue, guildId, paused = false) {
  return inPlayerChain(guildId, async () => {
    const existing = playerMessages.get(guildId);
    if (!existing || !queue.current) return;
    try {
      const msg = await channel.messages.fetch(existing.messageId);
      await msg.edit(await playerPayload(queue, paused));
    } catch { /* ignore */ }
  });
}

function clearPlayerMessage(channel, guildId) {
  stopPlayerRefresh(guildId);
  return inPlayerChain(guildId, async () => {
    const existing = playerMessages.get(guildId);
    if (!existing) return;
    try {
      const msg = await channel.messages.fetch(existing.messageId);
      await msg.edit({ components: [] }); // remove buttons, keep the card/embed
    } catch {}
    playerMessages.delete(guildId);
  });
}

// ── Button interaction handler ────────────────────────────────────────────────

async function handleButton(interaction) {
  const q = getQueue(interaction.guildId);

  if (!q?.current) {
    return interaction.reply({ embeds: [errorEmbed('Nothing Playing', 'There\'s nothing playing right now~! 🥺')], flags: MessageFlags.Ephemeral });
  }

  if (interaction.customId === 'player_grab') {
    const track = q.current;
    const sent = await interaction.user.send({ embeds: [grabEmbed(track)] }).then(() => true, () => false);
    return interaction.reply({
      ...(sent ? grabPayload(track) : { embeds: [errorEmbed('DMs Closed', 'I can\'t DM you~ 🥺 Open your DMs for this server and try again!')] }),
      flags: MessageFlags.Ephemeral,
    });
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
      cycleLoop(q);
      await updatePlayerMessage(interaction.channel, q, interaction.guildId, q.isPaused());
      break;

    case 'player_back': {
      const prev = q.back();
      if (!prev) {
        await interaction.followUp({ embeds: [errorEmbed('Nothing Before', 'There\'s no previous song yet~! 🥺')], flags: MessageFlags.Ephemeral });
        break;
      }
      await waitTrackStart(q);
      await sendPlayerMessage(interaction.channel, q, interaction.guildId);
      break;
    }

    case 'player_stop':
      await clearPlayerMessage(interaction.channel, interaction.guildId);
      q.stop();
      deleteQueue(interaction.guildId, q);
      queueStore.remove(interaction.guildId);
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

  // ── Spotify: cada canción se busca en YouTube ───────────────────────────────
  if (isSpotifyUrl(query)) {
    const msg = await message.reply({ embeds: [infoEmbed('🔍 Searching~!', 'Reading the Spotify link... 🌸')] });
    let link;
    try {
      link = await getSpotify().resolve(query);
    } catch (err) {
      console.error('[play:spotify]', err.message);
      const text = err instanceof SpotifyError ? err.message : 'No pude leer ese enlace de Spotify~ 🥺';
      msg.edit({ embeds: [errorEmbed('Spotify', text)] }).catch(() => {});
      return;
    }
    if (link.type === 'track') return playSingle(message, voiceChannel, msg, () => resolveTrack(link.query));
    return playLazyList(message, voiceChannel, msg, link.title, link.queries, shouldShuffle);
  }

  // ── Set de SoundCloud ───────────────────────────────────────────────────────
  if (isSoundCloudSet(query)) {
    const msg = await message.reply({ embeds: [infoEmbed('🌸 Loading Playlist~!', reply('playlist'))] });
    let set;
    try {
      set = await fetchSoundCloudSet(query);
    } catch (err) {
      console.error('[play:soundcloud]', err.message);
      msg.edit({ embeds: [errorEmbed('Playlist Error', 'I couldn\'t load that SoundCloud set~ 🥺 Make sure it\'s public!')] }).catch(() => {});
      return;
    }
    return playLazyList(message, voiceChannel, msg, set.title, set.urls, shouldShuffle);
  }

  // ── Radio/Mix ───────────────────────────────────────────────────────────────
  if (isRadioUrl(query)) {
    const cleanUrl = cleanRadioUrl(query);

    const msg = await message.reply({ embeds: [infoEmbed('🔍 Searching~!', 'Looking up the video... 🌸')] });
    MusicQueue.prefetchStreamUrl(cleanUrl); // en paralelo con resolveTrack: arranca antes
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
        await announceAdded(msg, track, queue, message.guildId);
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
  if (YT_URL_REGEX.test(query)) MusicQueue.prefetchStreamUrl(query); // en paralelo con resolveTrack
  // Entrar al canal de voz mientras yt-dlp busca: así no se espera una cosa tras otra.
  const queueP = ensureQueue(message, voiceChannel);
  queueP.catch(() => {});
  try {
    const track = await resolveTrack(query);
    MusicQueue.prefetchStreamUrl(track.url); // la URL directa se pide ya, sin esperar al canal
    track.requester = message.author.username;
    track.requesterId = message.author.id;
    const queue = await queueP;
    await queue.enqueue(track);

    const isNowPlaying = queue.current?.url === track.url;
    if (isNowPlaying) {
      await msg.delete().catch(() => {});
      await sendPlayerMessage(message.channel, queue, message.guildId);
    } else {
      await announceAdded(msg, track, queue, message.guildId);
    }
  } catch (err) {
    console.error('[play]', err.message);
    // No se borra la cola: si ya sonaba música debe seguir funcionando.
    msg.edit({ embeds: [errorEmbed('Not Found', 'I couldn\'t find that song~ 🥺 Try a different search!')] }).catch(() => {});
  }
}

/** Encola una canción que da `getTrack` y actualiza el mensaje `msg`. */
async function playSingle(message, voiceChannel, msg, getTrack) {
  const queueP = ensureQueue(message, voiceChannel);
  queueP.catch(() => {});
  try {
    const track = await getTrack();
    MusicQueue.prefetchStreamUrl(track.url);
    track.requester = message.author.username;
    track.requesterId = message.author.id;
    const queue = await queueP;
    await queue.enqueue(track);
    if (queue.current?.url === track.url) {
      await msg.delete().catch(() => {});
      await sendPlayerMessage(message.channel, queue, message.guildId);
    } else {
      await announceAdded(msg, track, queue, message.guildId);
    }
  } catch (err) {
    console.error('[play]', err.message);
    msg.edit({ embeds: [errorEmbed('Not Found', 'I couldn\'t find that song~ 🥺 Try a different search!')] }).catch(() => {});
  }
}

/**
 * Lista de búsquedas o enlaces (Spotify, sets de SoundCloud): la primera suena
 * enseguida y el resto se va buscando y encolando en segundo plano.
 */
async function playLazyList(message, voiceChannel, msg, title, items, shouldShuffle) {
  try {
    const queue = await ensureQueue(message, voiceChannel);
    const tag = t => { t.requester = message.author.username; t.requesterId = message.author.id; return t; };
    const { firstTrack, totalEstimate } = await resolveListLazy(items, shouldShuffle, batch => {
      if (queue._destroyed || getQueue(message.guildId) !== queue) return false; // la cola ya no existe
      queue.enqueueMany(batch.map(tag));
    }, { title });
    await queue.enqueue(tag(firstTrack));
    await msg.edit({ embeds: [playlistEmbed(title, firstTrack, totalEstimate, shouldShuffle)] });
    await sendPlayerMessage(message.channel, queue, message.guildId);
  } catch (err) {
    console.error('[play:list]', err.message);
    msg.edit({ embeds: [errorEmbed('Playlist Error', 'I couldn\'t load that playlist~ 🥺 Make sure it\'s public!')] }).catch(() => {});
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
  queueStore.remove(message.guildId); // parar a propósito = no recuperar esta cola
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

/** off → canción → cola → off */
function cycleLoop(q) {
  const mode = loopModeOf(q);
  setLoopMode(q, mode === 'off' ? 'track' : mode === 'track' ? 'queue' : 'off');
}

function setLoopMode(q, mode) {
  q.looping   = mode === 'track';
  q.loopQueue = mode === 'queue';
  q._reportQueue?.(); // la precarga puede cambiar
}

const LOOP_TEXT = {
  off:   ['🔁 Loop OFF~', 'Loop disabled~!', 'warning'],
  track: ['🔂 Loop: this song~! 💕', 'Looping this song~! 🌸', 'success'],
  queue: ['🔁 Loop: whole queue~! 💕', 'When the queue ends it starts again from the top~! 🌸', 'success'],
};

async function loop(message, args = []) {
  const q = getQueue(message.guildId);
  if (!q?.current) return message.reply({ embeds: [errorEmbed('Nothing Playing', 'Nothing is playing to loop~!')] });
  const deny = controlGuard(message.member, q, message.guild);
  if (deny) return message.reply({ embeds: [denyEmbed(deny)] });
  const arg = String(args[0] ?? '').toLowerCase();
  const wanted = { off: 'off', no: 'off', song: 'track', track: 'track', cancion: 'track', queue: 'queue', cola: 'queue', all: 'queue' }[arg];
  if (wanted) setLoopMode(q, wanted); else cycleLoop(q);
  await updatePlayerMessage(message.channel, q, message.guildId, q.isPaused());
  const [title, text, color] = LOOP_TEXT[loopModeOf(q)];
  return message.reply({ embeds: [infoEmbed(title, text, color)] });
}

/** Espera a que empiece la siguiente pista (máx. 5 s). */
function waitTrackStart(q, ms = 5000) {
  return new Promise(resolve => {
    const onStart = t => { clearTimeout(timer); resolve(t); };
    const timer = setTimeout(() => { q.off('trackStart', onStart); resolve(null); }, ms);
    q.once('trackStart', onStart);
  });
}

// ── !back ─────────────────────────────────────────────────────────────────────

async function back(message) {
  const q = getQueue(message.guildId);
  if (!q) return message.reply({ embeds: [errorEmbed('Nothing Playing', 'Nothing is playing right now~! 🥺')] });
  const deny = controlGuard(message.member, q, message.guild);
  if (deny) return message.reply({ embeds: [denyEmbed(deny)] });
  const prev = q.back();
  if (!prev) return message.reply({ embeds: [errorEmbed('Nothing Before', 'There\'s no previous song yet~! 🥺')] });
  await waitTrackStart(q);
  await sendPlayerMessage(message.channel, q, message.guildId);
  return message.reply({ embeds: [infoEmbed('⏮️ Going back~!', `Playing **${linkText(prev.title, prev.url)}** again 🌸`, 'success')] });
}

// ── !sleep ────────────────────────────────────────────────────────────────────

async function sleep(message, args) {
  const q = getQueue(message.guildId);
  const p = guildSettings.get(message.guildId).prefix;
  if (!q?.current) return message.reply({ embeds: [errorEmbed('Nothing Playing', 'Nothing is playing right now~! 🥺')] });
  const arg = String(args[0] ?? '').toLowerCase();
  if (!arg) {
    if (!q.sleepAt) return message.reply({ embeds: [infoEmbed('😴 Sleep timer', `No timer set. Use \`${p}sleep 30m\` (or 1h, 1h30m, 45...).`)] });
    return message.reply({ embeds: [infoEmbed('😴 Sleep timer', `I'll stop the music <t:${Math.floor(q.sleepAt / 1000)}:R>~ \`${p}sleep off\` to cancel.`)] });
  }
  const deny = controlGuard(message.member, q, message.guild);
  if (deny) return message.reply({ embeds: [denyEmbed(deny)] });
  if (['off', 'cancel', 'no'].includes(arg)) {
    q.setSleep(null);
    return message.reply({ embeds: [infoEmbed('😴 Sleep timer off~', 'The music keeps going 🎶', 'warning')] });
  }
  const ms = parseDuration(arg);
  if (!ms || ms < 60_000 || ms > 12 * 3_600_000) {
    return message.reply({ embeds: [errorEmbed('Bad Time', 'Give me a time between 1 minute and 12 hours, like `30m`, `1h` or `1h30m`~!')] });
  }
  const at = q.setSleep(ms);
  return message.reply({ embeds: [infoEmbed('😴 Sleep timer set~!', `I'll stop the music <t:${Math.floor(at / 1000)}:R> (<t:${Math.floor(at / 1000)}:t>). Oyasumi~ 🌙`, 'success')] });
}

// ── !grab ─────────────────────────────────────────────────────────────────────

function grabEmbed(track) {
  return new EmbedBuilder()
    .setColor(COLORS.primary)
    .setAuthor({ name: '💾 Saved for you~!' })
    .setTitle(String(track.title).slice(0, 256))
    .setURL(track.url)
    .setThumbnail(track.thumbnail || null)
    .addFields({ name: 'Duration', value: track.duration || '?', inline: true })
    .setTimestamp();
}

function grabPayload(track) {
  return { embeds: [infoEmbed('💾 Grab', `I sent **${linkText(track.title, track.url)}** to your DMs~! 💌`, 'success')] };
}

async function grab(message) {
  const q = getQueue(message.guildId);
  if (!q?.current) return message.reply({ embeds: [errorEmbed('Nothing Playing', 'Nothing is playing right now~! 🥺')] });
  const track = q.current;
  try {
    await message.author.send({ embeds: [grabEmbed(track)] });
    return message.reply({ ...grabPayload(track), ...(message.isInteraction ? { flags: MessageFlags.Ephemeral } : {}) });
  } catch {
    return message.reply({ embeds: [errorEmbed('DMs Closed', 'I can\'t DM you~ 🥺 Open your DMs for this server and try again!')] });
  }
}

// ── !search ───────────────────────────────────────────────────────────────────

/** Resultados de cada búsqueda, para el menú (id → track). Se olvidan a los 10 min. */
const searchResults = new Map();

async function search(message, args) {
  const query = args.join(' ').trim();
  const p = guildSettings.get(message.guildId).prefix;
  if (!query) return message.reply({ embeds: [errorEmbed('Missing Input', `What should I look for~? \`${p}search <song>\``)] });
  if (!message.member?.voice?.channel) return message.reply({ embeds: [errorEmbed('Not in Voice', reply('noVoice'))] });
  let tracks;
  try {
    tracks = await searchTracks(query, 5, 15_000);
  } catch (err) {
    console.error('[search]', err.message);
    tracks = [];
  }
  if (!tracks.length) return message.reply({ embeds: [errorEmbed('Not Found', 'I couldn\'t find anything~ 🥺 Try other words!')] });
  const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  searchResults.set(id, { tracks, userId: message.author.id, at: Date.now() });
  setTimeout(() => searchResults.delete(id), 10 * 60_000).unref?.();
  const { StringSelectMenuBuilder } = require('discord.js');
  const menu = new StringSelectMenuBuilder()
    .setCustomId(`search_${id}`)
    .setPlaceholder('Pick a song~ 🎵')
    .addOptions(tracks.map((t, i) => ({
      label: String(t.title).slice(0, 100),
      description: `${t.duration || '?'}${t.channel ? ` · ${t.channel}` : ''}`.slice(0, 100),
      value: String(i),
      emoji: ['1️⃣', '2️⃣', '3️⃣', '4️⃣', '5️⃣'][i],
    })));
  const list = tracks.map((t, i) => `**${i + 1}.** ${linkText(t.title, t.url)} \`${t.duration || '?'}\``).join('\n');
  return message.reply({
    embeds: [infoEmbed(`🔍 Results for "${query.slice(0, 80)}"`, list)],
    components: [new ActionRowBuilder().addComponents(menu)],
  });
}

/** Alguien eligió una canción del menú de !search. */
async function handleSearchSelect(interaction) {
  const id = interaction.customId.slice('search_'.length);
  const entry = searchResults.get(id);
  if (!entry) {
    return interaction.reply({ embeds: [errorEmbed('Too Late', 'That search expired~ Search again! 🌸')], flags: MessageFlags.Ephemeral });
  }
  const track = entry.tracks[Number(interaction.values[0])];
  if (!track) return interaction.deferUpdate();
  const member = await interaction.guild.members.fetch(interaction.user.id);
  const voiceChannel = member.voice?.channel;
  if (!voiceChannel) {
    return interaction.reply({ embeds: [errorEmbed('Not in Voice', reply('noVoice'))], flags: MessageFlags.Ephemeral });
  }
  searchResults.delete(id);
  await interaction.update({ components: [] }).catch(() => {});
  lastTextChannels.set(interaction.guildId, interaction.channelId);
  const msg = await interaction.channel.send({ embeds: [infoEmbed('🎵 Picked~!', `Adding **${linkText(track.title, track.url)}**... 🌸`)] });
  const like = {
    guildId: interaction.guildId, guild: interaction.guild, channel: interaction.channel,
    member, author: interaction.user,
  };
  return playSingle(like, voiceChannel, msg, async () => ({ ...track }));
}

// ── !247 ──────────────────────────────────────────────────────────────────────

function stay247(message, args) {
  const settings = guildSettings.get(message.guildId);
  const arg = String(args[0] ?? '').toLowerCase();
  if (arg && !['on', 'off'].includes(arg)) {
    return message.reply({ embeds: [errorEmbed('Usage', `\`${settings.prefix}247 on\` or \`${settings.prefix}247 off\``)] });
  }
  if (arg && !isDJ(message.member, settings)) {
    return message.reply({ embeds: [errorEmbed('DJ Only', 'Only DJs can change 24/7 mode~! 🎀')] });
  }
  const enabled = arg ? arg === 'on' : !settings.stay247;
  guildSettings.set(message.guildId, { stay247: enabled });
  const q = getQueue(message.guildId);
  if (q) {
    q.stay247 = enabled;
    if (!enabled && !q.current) q._armIdleTimer();
  }
  return message.reply({ embeds: [infoEmbed(
    enabled ? '🌙 24/7 ON~!' : '🌙 24/7 OFF~',
    enabled ? 'I\'ll stay in the voice channel even when nothing is playing~ 💕' : 'I\'ll leave after a while with nothing playing~',
    enabled ? 'success' : 'warning')] });
}

// ── !sponsorblock ─────────────────────────────────────────────────────────────

function sponsorblockCmd(message, args) {
  const settings = guildSettings.get(message.guildId);
  const arg = String(args[0] ?? '').toLowerCase();
  if (arg && !['on', 'off'].includes(arg)) {
    return message.reply({ embeds: [errorEmbed('Usage', `\`${settings.prefix}sponsorblock on\` or \`off\``)] });
  }
  const enabled = arg ? arg === 'on' : !settings.sponsorBlock;
  guildSettings.set(message.guildId, { sponsorBlock: enabled });
  const q = getQueue(message.guildId);
  if (q) q.sponsorBlock = enabled;
  return message.reply({ embeds: [infoEmbed(
    enabled ? '✂️ SponsorBlock ON~!' : '✂️ SponsorBlock OFF~',
    enabled ? 'I\'ll skip intros, talking and other non-music parts of music videos~ 🎶' : 'Music videos play in full~',
    enabled ? 'success' : 'warning')] });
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

async function nowPlaying(message) {
  const q = getQueue(message.guildId);
  if (!q?.current) return message.reply({ embeds: [errorEmbed('Nothing Playing', 'Nothing is playing right now~! 🥺')] });
  const { attachments, ...payload } = await playerPayload(q, q.isPaused());
  return message.reply(payload);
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

// ── !lyrics ───────────────────────────────────────────────────────────────────

async function lyrics(message, args) {
  const q = getQueue(message.guildId);
  const query = args.join(' ').trim() || q?.current?.title;
  if (!query) {
    const { prefix } = guildSettings.get(message.guildId);
    return message.reply({ embeds: [errorEmbed('Which Song?', `Nothing is playing~ Try \`${prefix}lyrics <song name>\``)] });
  }
  const msg = await message.reply({ embeds: [infoEmbed('🔍 Looking for lyrics~!', `\`${linkText(query)}\`... 🎤`)] });
  try {
    const found = await findLyrics(query);
    if (!found) {
      return msg.edit({ embeds: [errorEmbed('No Lyrics', 'Gomen~ I couldn\'t find lyrics for that one 🥺 Try `lyrics <artist - song>`')] });
    }
    const chunks = splitLyrics(found.lyrics);
    const shown = chunks.slice(0, 3);
    const embeds = shown.map((text, i) => {
      const e = new EmbedBuilder().setColor(COLORS.primary).setDescription(text);
      if (i === 0) e.setAuthor({ name: `🎤 ${found.title} — ${found.artist}`.slice(0, 256) });
      if (i === shown.length - 1) e.setFooter({ text: chunks.length > 3 ? 'Lyrics cut short (too long) · LRCLIB' : 'Lyrics from LRCLIB' });
      return e;
    });
    await msg.edit({ embeds: [embeds[0]] });
    for (const e of embeds.slice(1)) await message.channel.send({ embeds: [e] });
  } catch (err) {
    console.error('[lyrics]', err.message);
    msg.edit({ embeds: [errorEmbed('Lyrics Error', 'The lyrics service didn\'t answer~ fuē... 🥺 Try again later!')] }).catch(() => {});
  }
}

// ── !filter ───────────────────────────────────────────────────────────────────

function filterList(prefix) {
  return Object.entries(FILTERS).map(([id, f]) => `${f.emoji} \`${prefix}filter ${id}\` — ${f.label}`).join('\n') +
    `\n❌ \`${prefix}filter off\` — no filter`;
}

async function filter(message, args) {
  const q = getQueue(message.guildId);
  const { prefix } = guildSettings.get(message.guildId);
  const name = (args[0] ?? '').toLowerCase();
  if (!name) {
    const active = getFilter(q?.filter);
    return message.reply({ embeds: [infoEmbed('🎛️ Audio Filters', `Now: **${active ? `${active.emoji} ${active.label}` : 'none'}**\n\n${filterList(prefix)}`)] });
  }
  if (!q?.current) return message.reply({ embeds: [errorEmbed('Nothing Playing', 'Play something first, then add a filter~! 🎛️')] });
  const deny = controlGuard(message.member, q, message.guild);
  if (deny) return message.reply({ embeds: [denyEmbed(deny)] });
  const off = /^(off|none|clear|reset)$/.test(name);
  if (!off && !getFilter(name)) {
    return message.reply({ embeds: [errorEmbed('Unknown Filter', filterList(prefix))] });
  }
  q.setFilter(off ? null : name);
  const f = getFilter(q.filter);
  await updatePlayerMessage(message.channel, q, message.guildId, q.isPaused());
  return message.reply({ embeds: [infoEmbed(f ? `${f.emoji} ${f.label} ON~!` : '🎛️ Filter OFF', 'It\'ll kick in in a few seconds~ 🎶', 'success')] });
}

// ── !autoplay ─────────────────────────────────────────────────────────────────

function autoplay(message, args) {
  const settings = guildSettings.get(message.guildId);
  const q = getQueue(message.guildId);
  if (!args.length) {
    return message.reply({ embeds: [infoEmbed('📻 Autoplay', settings.autoplay
      ? 'ON: when the queue ends I keep playing similar songs~'
      : `OFF: I stop when the queue ends. Turn it on with \`${settings.prefix}autoplay on\``)] });
  }
  const on = /^(on|si|sí|yes|true|1)$/i.test(args[0]);
  const off = /^(off|no|false|0)$/i.test(args[0]);
  if (!on && !off) return message.reply({ embeds: [errorEmbed('On or Off?', `\`${settings.prefix}autoplay on\` or \`${settings.prefix}autoplay off\`~`)] });
  if (q) {
    const deny = controlGuard(message.member, q, message.guild);
    if (deny) return message.reply({ embeds: [denyEmbed(deny)] });
    q.autoplay = on;
  } else if (settings.djRoleId && !isDJ(message.member, settings)) {
    return message.reply({ embeds: [errorEmbed('DJ Only', `Only DJs can do that~! 🎧 (rol <@&${settings.djRoleId}>)`)] });
  }
  guildSettings.set(message.guildId, { autoplay: on });
  return message.reply({ embeds: [infoEmbed(`📻 Autoplay ${on ? 'ON' : 'OFF'}`, on ? 'When the queue ends I\'ll keep the music going~ 🎶' : 'I\'ll stop when the queue ends~', 'success')] });
}

// ── !restore ──────────────────────────────────────────────────────────────────

async function restoreQueue(message) {
  const saved = queueStore.load(message.guildId);
  if (!saved) return message.reply({ embeds: [errorEmbed('Nothing Saved', 'There\'s no saved queue from the last 24 h~ 🥺')] });
  const voiceChannel = message.member?.voice?.channel;
  if (!voiceChannel) return message.reply({ embeds: [errorEmbed('Not in Voice', reply('noVoice'))] });
  if (getQueue(message.guildId)?.current) {
    return message.reply({ embeds: [errorEmbed('Already Playing', 'Stop the current music first if you want the old queue back~')] });
  }
  return startRestoredQueue(message, voiceChannel, saved);
}

/** Pone a sonar una cola guardada (lo usan !restore y el arranque del bot). */
async function startRestoredQueue(message, voiceChannel, saved) {
  // con canal de música, la cola recuperada siempre vive ahí
  const musicCh = musicChannelOf(message.guild);
  if (musicCh && musicCh.id !== message.channel.id) {
    message = {
      guildId: message.guildId, guild: message.guild, author: message.author, member: message.member,
      channel: musicCh, reply: d => musicCh.send(d),
    };
  }
  lastTextChannels.set(message.guildId, message.channel.id);
  const queue = await ensureQueue(message, voiceChannel);
  await queue.restore(saved);
  const total = (saved.current ? 1 : 0) + (saved.tracks?.length ?? 0);
  // aviso corto que se borra solo; el reproductor ya enseña la cola
  const note = await message.reply({ content: `💾 Back where we left off: ${total} song${total !== 1 ? 's' : ''}~ 🌸` }).catch(() => null);
  const ttl = config.cards.addedTtlSec;
  if (note && ttl > 0) {
    const t = setTimeout(() => note.delete().catch(() => {}), ttl * 1000);
    t.unref?.();
  }
  if (queue.current) await sendPlayerMessage(message.channel, queue, message.guildId);
  return queue;
}

// ── !playlist ─────────────────────────────────────────────────────────────────

function playlistHelp(p) {
  return [
    `\`${p}playlist list\` — your playlists`,
    `\`${p}playlist show <name>\` — songs in a playlist`,
    `\`${p}playlist save <name>\` — save the current song + queue`,
    `\`${p}playlist add <name>\` — add the current song`,
    `\`${p}playlist load <name> [shuffle]\` — play it`,
    `\`${p}playlist remove <name> <n>\` — remove song #n`,
    `\`${p}playlist delete <name>\` — delete it`,
  ].join('\n');
}

async function playlist(message, args) {
  const { prefix } = guildSettings.get(message.guildId);
  const sub = (args[0] ?? 'list').toLowerCase();
  const rest = args.slice(1);
  const userId = message.author.id;
  const ok = (title, text) => message.reply({ embeds: [infoEmbed(title, text, 'success')] });
  const fail = (title, text) => message.reply({ embeds: [errorEmbed(title, text)] });

  try {
    switch (sub) {
      case 'list': {
        const lists = playlists.list(userId);
        if (!lists.length) return message.reply({ embeds: [infoEmbed('🎶 Your Playlists', `You don't have any yet~\n\n${playlistHelp(prefix)}`)] });
        return message.reply({ embeds: [infoEmbed('🎶 Your Playlists', lists.map(l => `• **${linkText(l.name)}** — ${l.count} song${l.count !== 1 ? 's' : ''}`).join('\n'))] });
      }

      case 'show': {
        const pl = playlists.get(userId, rest.join(' '));
        if (!pl) return fail('Not Found', 'You don\'t have a playlist with that name~');
        const lines = pl.tracks.slice(0, 20).map((t, i) => `\`${i + 1}.\` [${linkText(t.title)}](${t.url}) \`${t.duration}\``);
        if (pl.tracks.length > 20) lines.push(`*...and ${pl.tracks.length - 20} more~*`);
        return message.reply({ embeds: [infoEmbed(`🎶 ${pl.name}`, lines.join('\n') || '*Empty~*')] });
      }

      case 'save': {
        const q = getQueue(message.guildId);
        const tracks = [q?.current, ...(q?.tracks ?? [])].filter(Boolean);
        if (!tracks.length) return fail('Nothing to Save', 'Play some songs first, then save them~ 🎵');
        const r = playlists.save(userId, rest.join(' '), tracks);
        return ok('💾 Playlist Saved~!', `**${linkText(r.name)}** — ${r.count} songs${r.truncated ? ' (cut to the limit)' : ''} 🌸`);
      }

      case 'add': {
        const current = getQueue(message.guildId)?.current;
        if (!current) return fail('Nothing Playing', 'Play the song you want to add first~ 🎵');
        const r = playlists.add(userId, rest.join(' '), [current]);
        return ok('➕ Added~!', `[${linkText(current.title)}](${current.url}) → **${linkText(r.name)}** (${r.count} songs)`);
      }

      case 'load': {
        const shuffleFlag = rest.at(-1)?.toLowerCase() === 'shuffle';
        const name = (shuffleFlag ? rest.slice(0, -1) : rest).join(' ');
        const pl = playlists.get(userId, name);
        if (!pl) return fail('Not Found', 'You don\'t have a playlist with that name~');
        if (!pl.tracks.length) return fail('Empty Playlist', 'That playlist has no songs~');
        const voiceChannel = message.member?.voice?.channel;
        if (!voiceChannel) return fail('Not in Voice', reply('noVoice'));
        const existing = getQueue(message.guildId);
        if (existing?.current && existing.voiceChannelId && existing.voiceChannelId !== voiceChannel.id) {
          return fail('Busy', 'I\'m already playing in another voice channel~! Join me there 🎀');
        }
        lastTextChannels.set(message.guildId, message.channel.id);
        const tracks = pl.tracks.map(t => ({ ...t, requester: message.author.username, requesterId: userId }));
        if (shuffleFlag) shuffleArray(tracks);
        const queue = await ensureQueue(message, voiceChannel);
        const wasIdle = !queue.current;
        await queue.enqueueMany(tracks);
        await ok('🎶 Playlist Loaded~!', `**${linkText(pl.name)}** — ${tracks.length} songs${shuffleFlag ? ' (shuffled)' : ''} 🌸`);
        if (wasIdle && queue.current) await sendPlayerMessage(message.channel, queue, message.guildId);
        return;
      }

      case 'remove': {
        const n = Number.parseInt(rest.at(-1), 10);
        const name = rest.slice(0, -1).join(' ');
        if (!Number.isFinite(n) || !name) return fail('How?', `\`${prefix}playlist remove <name> <n>\``);
        const removed = playlists.removeTrack(userId, name, n);
        if (!removed) return fail('Not Found', 'Check the playlist name and the song number~');
        return ok('🗑️ Removed~!', `[${linkText(removed.title)}](${removed.url})`);
      }

      case 'delete': {
        if (!playlists.delete(userId, rest.join(' '))) return fail('Not Found', 'You don\'t have a playlist with that name~');
        return ok('🗑️ Playlist Deleted', 'Gone~ 🌸');
      }

      default:
        return message.reply({ embeds: [infoEmbed('🎶 Playlists', playlistHelp(prefix))] });
    }
  } catch (err) {
    if (err instanceof PlaylistError) return fail('Playlist', err.message);
    throw err;
  }
}

// ── !alerts ───────────────────────────────────────────────────────────────────

function alertsStatus(cfg) {
  const p = cfg.prefix;
  const where = !cfg.alertsChannelId ? '*off*'
    : cfg.alertsEnabled === false ? `<#${cfg.alertsChannelId}> (*paused from the launcher*)`
    : `<#${cfg.alertsChannelId}>`;
  return [
    `📢 Channel: ${where}`,
    `🎁 Free Epic games: **${cfg.alertFreeGames ? 'ON' : 'OFF'}**`,
    `🔥 Deals: **${cfg.alertDeals ? 'ON' : 'OFF'}** (−${cfg.dealsMinDiscount}% or more)`,
    '',
    `\`${p}alerts channel #channel\` · \`${p}alerts off\``,
    `\`${p}alerts freegames on|off\` · \`${p}alerts deals on|off\``,
    `\`${p}alerts discount <50-95>\` · \`${p}alerts now\``,
  ].join('\n');
}

async function alerts(message, args) {
  const cfg = guildSettings.get(message.guildId);
  const sub = (args[0] ?? '').toLowerCase();
  if (!sub || sub === 'status') return message.reply({ embeds: [infoEmbed('📢 Game Alerts', alertsStatus(cfg))] });
  if (!isAdmin(message.member)) return message.reply({ embeds: [ADMIN_ONLY] });
  const onOff = v => (/^(on|si|sí|yes|true|1)$/i.test(v ?? '') ? true : /^(off|no|false|0)$/i.test(v ?? '') ? false : null);
  const saved = patch => {
    const next = guildSettings.set(message.guildId, patch);
    return message.reply({ embeds: [infoEmbed('📢 Game Alerts Updated~!', alertsStatus(next), 'success')] });
  };

  switch (sub) {
    case 'channel': {
      const id = message.mentions?.channels?.first?.()?.id ?? (String(args[1] ?? '').replace(/\D/g, '') || message.channel?.id);
      const ch = id && message.guild.channels.cache.get(id);
      if (!ch?.isTextBased?.() || !ch.permissionsFor(message.guild.members.me)?.has(['ViewChannel', 'SendMessages', 'EmbedLinks'])) {
        return message.reply({ embeds: [errorEmbed('Can\'t Post There', 'Pick a text channel where I can send messages and embeds~ 📢')] });
      }
      return saved({ alertsChannelId: ch.id, alertsEnabled: true });
    }
    case 'off':
      return saved({ alertsChannelId: null });
    case 'freegames':
    case 'deals': {
      const v = onOff(args[1]);
      if (v === null) return message.reply({ embeds: [errorEmbed('On or Off?', `\`${cfg.prefix}alerts ${sub} on\` or \`off\`~`)] });
      return saved(sub === 'deals' ? { alertDeals: v } : { alertFreeGames: v });
    }
    case 'discount': {
      const n = Number.parseInt(args[1], 10);
      if (!Number.isFinite(n) || n < 50 || n > 95) return message.reply({ embeds: [errorEmbed('Invalid Discount', 'Use a number from 50 to 95~')] });
      return saved({ dealsMinDiscount: n });
    }
    case 'now': {
      if (!cfg.alertsChannelId) return message.reply({ embeds: [errorEmbed('No Channel', `Set one first: \`${cfg.prefix}alerts channel #channel\``)] });
      const a = getAlerts();
      if (!a) return message.reply({ embeds: [errorEmbed('Not Ready', 'Give me a moment, I\'m still starting~')] });
      const msg = await message.reply({ embeds: [infoEmbed('🔍 Checking the stores~!', 'One moment... 🎮')] });
      const r = (await a.run({ guildIds: [message.guildId] }))[message.guildId];
      const text = !r ? 'Nothing to check (alerts are off?)'
        : r.error ? `Hmm~ ${r.error} 🥺`
        : r.free || r.deals ? `Posted ${r.free} free game${r.free !== 1 ? 's' : ''} and ${r.deals} deal${r.deals !== 1 ? 's' : ''} in <#${cfg.alertsChannelId}>~ 🎉`
        : 'Nothing new since the last check~ I\'ll keep watching! 👀';
      return msg.edit({ embeds: [infoEmbed('📢 Game Alerts', text, r?.error ? 'error' : 'success')] });
    }
    default:
      return message.reply({ embeds: [infoEmbed('📢 Game Alerts', alertsStatus(cfg))] });
  }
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

// ── Canal de música ───────────────────────────────────────────────────────────

const MUSIC_CHANNEL_NOTICE_MS = 8000;

/** Canal de música del servidor si está puesto y Ayame puede escribir en él. */
function musicChannelOf(guild) {
  const id = guild && guildSettings.get(guild.id).musicChannelId;
  const ch = id && guild.channels.cache.get(id);
  return ch?.isTextBased?.() ? ch : null;
}

/**
 * ¿Se puede usar un comando de música aquí? Si hay canal de música y es otro,
 * avisa (efímero en la barra; con prefijo, el aviso se borra solo) y da false.
 */
async function inMusicChannel(message) {
  const id = message.guild && guildSettings.get(message.guildId).musicChannelId;
  if (!id || message.channel?.id === id) return true;
  if (!message.guild.channels.cache.has(id)) return true; // canal borrado: no bloquear
  const text = `🎵 Music lives in <#${id}>~ Ask me there!`;
  if (message.isInteraction) {
    await message.reply({ content: text, flags: MessageFlags.Ephemeral }).catch(() => {});
  } else {
    const sent = await message.reply({ content: text, allowedMentions: { repliedUser: false } }).catch(() => null);
    if (sent) {
      const t = setTimeout(() => sent.delete().catch(() => {}), MUSIC_CHANNEL_NOTICE_MS);
      t.unref?.();
    }
  }
  return false;
}

/** Envuelve un comando de música para que solo funcione en su canal. */
function musicOnly(run) {
  return async (message, args) => {
    if (!(await inMusicChannel(message))) return;
    // una cola que empezó en otro canal (antes de poner el de música) se muda aquí
    const q = getQueue(message.guildId);
    const musicId = guildSettings.get(message.guildId).musicChannelId;
    if (q && musicId && message.channel?.id === musicId && q.textChannel?.id !== musicId) {
      q.textChannel = message.channel;
    }
    return run(message, args);
  };
}

function musicchannel(message, args) {
  const settings = guildSettings.get(message.guildId);
  if (!args.length) {
    return message.reply({ embeds: [infoEmbed('🎵 Music Channel', settings.musicChannelId
      ? `Music commands and messages only go to <#${settings.musicChannelId}>~\nTurn it off with \`${settings.prefix}musicchannel off\``
      : `Music works in any channel~\nSet one with \`${settings.prefix}musicchannel #channel\``)] });
  }
  if (!isAdmin(message.member) && !isDJ(message.member, settings)) return message.reply({ embeds: [ADMIN_ONLY] });
  if (/^(off|none|no)$/i.test(args[0])) {
    guildSettings.set(message.guildId, { musicChannelId: null });
    return message.reply({ embeds: [infoEmbed('🎵 Music Channel Off', 'Music works in any channel again~! 💕', 'success')] });
  }
  const id = args[0].replace(/\D/g, '');
  const ch = id && message.guild.channels.cache.get(id);
  if (!ch?.isTextBased?.()) {
    return message.reply({ embeds: [errorEmbed('Channel Not Found', `Mention a text channel~! \`${settings.prefix}musicchannel #music\``)] });
  }
  guildSettings.set(message.guildId, { musicChannelId: ch.id });
  return message.reply({ embeds: [infoEmbed('🎵 Music Channel Set~!', `From now on music lives in <#${ch.id}>~ 🎶`, 'success')] });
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
  fun:    { label: 'Friends', emoji: '🎉' },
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
      c('search <song>', 'pick from 5 results'),
      c('back', 'previous song (also the ⏮️ button)'),
      c('loop [song | queue | off]', 'repeat the song or the whole queue'),
      c('sleep <30m | 1h | off>', 'stop the music after a while'),
      c('grab', 'DM yourself the current song (also the 💾 button)'),
      c('247 [on | off]', 'stay in voice even with nothing playing'),
      c('sponsorblock [on | off]', 'skip intros and talking in music videos'),
      c('filter [name | off]', 'audio filters: bassboost, nightcore, vaporwave, 8d...'),
      c('autoplay [on | off]', 'keep playing similar songs when the queue ends'),
      c('lyrics [song]', 'lyrics of the current song (or another)'),
    ];
    case 'queue': return [
      c('queue', 'show the queue'),
      c('shuffle', 'shuffle it'),
      c('remove <n>', 'remove song #n'),
      c('move <from> <to>', 'move a song'),
      c('clear', 'empty the queue (the current song keeps playing)'),
      c('restore', 'bring back the queue from before a restart'),
      c('playlist list | show | save | add | load | remove | delete', 'your own playlists'),
    ];
    case 'games': return [
      c('freegames', 'free games on Epic, Steam & more'),
      c('deals', 'top 10 game deals right now'),
      c('alerts', 'auto-post free Epic games and good deals in a channel (admins)'),
    ];
    case 'fun': return [
      c('trivia [rounds] [topic]', 'guess the song! (`trivia stop` to end)'),
      c('wrapped [month | all]', 'your server\'s music Wrapped'),
      c('meetup <21:00 | 2h | tomorrow 20:30> <game>', 'plan a session, everyone answers going / late / can\'t'),
      c('remind <2h | 21:30> <text>', 'remind you later (`remind list`, `remind delete <n>`)'),
      c('birthday set 25/12', 'Ayame congratulates you on your day (`birthday` to see them)'),
      c('poll Question | option 1 | option 2', 'quick poll'),
      c('tts <text>', 'read aloud in voice (`tts channel #c` reads a whole channel)'),
    ];
    case 'server': return [
      c('prefix [new]', 'show or change my prefix (admins)'),
      c('dj [@role | off]', 'DJ role: only DJs control stop, volume, seek... (admins)'),
      c('voteskip [on | off]', 'turn vote skip on or off (DJs)'),
    ];
    default: return [
      'Konnakiri~! Yo dayo! 👹 Here\'s everything Yo can do for you, humans:',
      '',
      `Use my prefix \`${p}\` or the slash commands: type \`/\` and pick Yo~ 🍶`,
      '',
      '🎵 **Music** — play, skip, volume, seek...',
      '📋 **Queue** — see, move and clean up the queue',
      '🎮 **Games** — free games and deals',
      '🎉 **Friends** — guess the song, Wrapped, meetups, reminders, birthdays, polls, TTS',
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
  const buttons = Object.entries(HELP_PAGES).map(([id, { label, emoji }]) => new ButtonBuilder()
    .setCustomId(`help_${id}`)
    .setLabel(label)
    .setEmoji(emoji)
    .setStyle(id === active ? ButtonStyle.Primary : ButtonStyle.Secondary));
  const rows = [];
  for (let i = 0; i < buttons.length; i += 5) rows.push(new ActionRowBuilder().addComponents(buttons.slice(i, i + 5)));
  return rows; // Discord admite 5 botones por fila
}

function help(message) {
  const { prefix } = guildSettings.get(message.guildId);
  return message.reply({ embeds: [helpEmbed('home', prefix)], components: helpButtons('home') });
}

/** Botones de la ayuda: cambian de página en el mismo mensaje. */
async function handleHelpButton(interaction) {
  const page = interaction.customId.slice('help_'.length);
  const { prefix } = guildSettings.get(interaction.guildId);
  return interaction.update({ embeds: [helpEmbed(page, prefix)], components: helpButtons(page) });
}

module.exports = {
  play, skip, forceSkip, stop, pause, resume, showQueue, loop, shuffle, nowPlaying, help,
  volume, seek, replay, remove, move, clear, prefixCmd, dj, voteskip,
  lyrics, filter, autoplay, restoreQueue, startRestoredQueue, playlist, alerts,
  back, sleep, grab, search, stay247, sponsorblockCmd, handleSearchSelect,
  musicchannel, musicOnly, musicChannelOf,
  handleButton, handleHelpButton, helpEmbed, getQueue, ensureQueue, controlGuard, denyEmbed, allQueues, getLastTextChannelId,
};
