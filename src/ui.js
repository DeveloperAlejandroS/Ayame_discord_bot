'use strict';

const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  escapeMarkdown,
} = require('discord.js');
const { COLORS } = require('./personality');
const { formatClock } = require('./timeutil');

// ── Thumbnail guard ───────────────────────────────────────────────────────────

function safeThumb(val) {
  if (!val || typeof val !== 'string') return null;
  if (val === 'NA' || val.trim() === '') return null;
  return val.startsWith('http') ? val : null;
}

/** Texto seguro para usar dentro de un enlace Markdown [texto](url). */
function linkText(val) {
  return escapeMarkdown(String(val ?? 'Unknown')).replace(/[\[\]]/g, '');
}

// ── Progress bar ──────────────────────────────────────────────────────────────

/**
 * Barra de progreso con la posición real (se calcula al enviar/editar el mensaje,
 * no se mueve sola). Sin duración conocida (directos) muestra solo el tiempo.
 * @param {boolean} paused
 * @param {number} position segundos reproducidos
 * @param {number} total duración en segundos (0 = desconocida)
 */
function progressBar(paused = false, position = 0, total = 0) {
  const SIZE = 20;
  const icon = paused ? '⏸' : '▶';
  if (!total) return `${icon} \`${formatClock(position)}\``;
  const filled = Math.min(SIZE, Math.max(0, Math.round((position / total) * SIZE)));
  const bar = '▰'.repeat(filled) + '▱'.repeat(SIZE - filled);
  return `${icon} \`${bar}\` \`${formatClock(position)} / ${formatClock(total)}\``;
}

// ── Now Playing embed ─────────────────────────────────────────────────────────

function nowPlayingEmbed(track, queue) {
  const thumb = safeThumb(track.thumbnail);
  const upNext = queue.tracks[0];
  const looping = queue.looping;

  const e = new EmbedBuilder()
    .setColor(COLORS.primary)
    .setAuthor({ name: '🎵 Now Playing' })
    .setTitle(track.title)
    .setURL(track.url)
    .addFields(
      { name: '⏱ Duration',    value: `\`${track.duration}\``,                       inline: true },
      { name: '👤 Requested by', value: track.requester ?? 'Unknown',                 inline: true },
      { name: '🔁 Loop',        value: looping ? '`ON`' : '`OFF`',                   inline: true },
      { name: '🔊 Volume',      value: `\`${queue.volume ?? 100}%\``,                 inline: true },
      { name: '▶ Progress',     value: progressBar(false, queue.positionSec ?? 0, track.durationSec ?? 0), inline: false },
      { name: '🎶 Up Next',     value: upNext ? `[${linkText(upNext.title)}](${upNext.url})` : '*Nothing — add more songs!*', inline: false }
    )
    .setFooter({ text: `${queue.tracks.length} song${queue.tracks.length !== 1 ? 's' : ''} in queue` })
    .setTimestamp();

  if (thumb) e.setThumbnail(thumb);

  return e;
}

// ── Paused embed ──────────────────────────────────────────────────────────────

function pausedEmbed(track, queue) {
  const thumb = safeThumb(track.thumbnail);
  const e = new EmbedBuilder()
    .setColor(COLORS.warning)
    .setAuthor({ name: '⏸ Paused' })
    .setTitle(track.title)
    .setURL(track.url)
    .addFields(
      { name: '⏱ Duration',    value: `\`${track.duration}\``, inline: true },
      { name: '👤 Requested by', value: track.requester ?? 'Unknown', inline: true },
      { name: '▶ Progress',    value: progressBar(true, queue?.positionSec ?? 0, track.durationSec ?? 0), inline: false },
    )
    .setFooter({ text: 'Use the ▶ button or resume to continue' });

  if (thumb) e.setThumbnail(thumb);
  return e;
}

// ── Added to queue embed ──────────────────────────────────────────────────────

function addedEmbed(track, position) {
  const thumb = safeThumb(track.thumbnail);
  const e = new EmbedBuilder()
    .setColor(COLORS.success)
    .setAuthor({ name: '➕ Added to Queue' })
    .setTitle(track.title)
    .setURL(track.url)
    .addFields(
      { name: '⏱ Duration', value: `\`${track.duration}\``,   inline: true },
      { name: '📍 Position', value: `\`#${position}\``,        inline: true },
      { name: '👤 Requested by', value: track.requester ?? 'Unknown', inline: true },
    );

  if (thumb) e.setThumbnail(thumb);
  return e;
}

// ── Playlist embed ────────────────────────────────────────────────────────────

function playlistEmbed(title, firstTrack, total, shuffled) {
  const thumb = safeThumb(firstTrack.thumbnail);
  const e = new EmbedBuilder()
    .setColor(COLORS.playlist)
    .setAuthor({ name: shuffled ? '🔀 Shuffled Playlist' : '📋 Playlist Loaded' })
    .setTitle(title)
    .addFields(
      { name: '🎵 Now Playing',  value: `[${linkText(firstTrack.title)}](${firstTrack.url})`, inline: false },
      { name: '🎶 Total Tracks', value: `~\`${total}\` songs loading in background`, inline: true },
    )
    .setFooter({ text: 'Songs are being loaded — keep the queue going!' })
    .setTimestamp();

  if (thumb) e.setThumbnail(thumb);
  return e;
}

// ── Queue embed ───────────────────────────────────────────────────────────────

function queueEmbed(queue) {
  const current = queue.current;
  const tracks  = queue.tracks;

  const lines = [];
  lines.push(`**Now Playing:**\n▶ [${linkText(current.title)}](${current.url}) \`${current.duration}\``);

  if (tracks.length === 0) {
    lines.push('\n*Queue is empty — add more songs!* 🌸');
  } else {
    lines.push(`\n**Up Next** (${tracks.length} songs):`);
    tracks.slice(0, 10).forEach((t, i) => {
      lines.push(`\`${i + 1}.\` [${linkText(t.title)}](${t.url}) \`${t.duration}\``);
    });
    if (tracks.length > 10) lines.push(`\n*...and \`${tracks.length - 10}\` more songs~*`);
  }

  const e = new EmbedBuilder()
    .setColor(COLORS.primary)
    .setAuthor({ name: '📋 Queue' })
    .setDescription(lines.join('\n'))
    .setFooter({ text: queue.looping ? '🔁 Looping current track' : `${tracks.length} songs remaining` });

  const thumb = safeThumb(current.thumbnail);
  if (thumb) e.setThumbnail(thumb);

  return e;
}

// ── Error embed ───────────────────────────────────────────────────────────────

function errorEmbed(title, description) {
  return new EmbedBuilder()
    .setColor(COLORS.error)
    .setAuthor({ name: '❌ ' + title })
    .setDescription(description);
}

// ── Info embed ────────────────────────────────────────────────────────────────

function infoEmbed(title, description, color = 'primary') {
  return new EmbedBuilder()
    .setColor(COLORS[color] ?? COLORS.primary)
    .setAuthor({ name: title })
    .setDescription(description);
}

// ── Player buttons ────────────────────────────────────────────────────────────

/** Modo de repetición de una cola: 'off', 'track' (la canción) o 'queue' (toda la cola). */
function loopModeOf(q) {
  if (q?.looping) return 'track';
  if (q?.loopQueue) return 'queue';
  return 'off';
}

const LOOP_LABEL = { off: 'Loop: OFF', track: 'Loop: Song', queue: 'Loop: Queue' };

/**
 * Botones del reproductor. `loop` acepta el modo ('off'|'track'|'queue') o un
 * booleano (true = repetir canción), por compatibilidad.
 */
function playerButtons(paused = false, loop = 'off') {
  const mode = loop === true ? 'track' : loop === false ? 'off' : loop;
  return [
    new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId('player_back')
        .setEmoji('⏮️')
        .setStyle(ButtonStyle.Secondary),

      new ButtonBuilder()
        .setCustomId('player_pause_resume')
        .setEmoji(paused ? '▶️' : '⏸️')
        .setLabel(paused ? 'Resume' : 'Pause')
        .setStyle(paused ? ButtonStyle.Success : ButtonStyle.Secondary),

      new ButtonBuilder()
        .setCustomId('player_skip')
        .setEmoji('⏭️')
        .setLabel('Skip')
        .setStyle(ButtonStyle.Primary),

      new ButtonBuilder()
        .setCustomId('player_stop')
        .setEmoji('⏹️')
        .setStyle(ButtonStyle.Danger),
    ),
    new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId('player_loop')
        .setEmoji(mode === 'track' ? '🔂' : '🔁')
        .setLabel(LOOP_LABEL[mode] ?? LOOP_LABEL.off)
        .setStyle(mode === 'off' ? ButtonStyle.Secondary : ButtonStyle.Success),

      new ButtonBuilder()
        .setCustomId('player_grab')
        .setEmoji('💾')
        .setLabel('Grab')
        .setStyle(ButtonStyle.Secondary),
    ),
  ];
}

module.exports = {
  progressBar,
  safeThumb,
  linkText,
  nowPlayingEmbed,
  pausedEmbed,
  addedEmbed,
  playlistEmbed,
  queueEmbed,
  errorEmbed,
  infoEmbed,
  playerButtons,
  loopModeOf,
};
