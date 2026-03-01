'use strict';

// Legacy shim — all new UI lives in ui.js
// This file is kept for any remaining internal references
const { safeThumb } = require('./ui');
const { EmbedBuilder } = require('discord.js');
const { COLORS } = require('./personality');

function makeEmbed(title, description, color = 'primary') {
  return new EmbedBuilder()
    .setTitle(title)
    .setDescription(description)
    .setColor(COLORS[color] ?? COLORS.primary);
}

function trackEmbed(title, track, extra = {}) {
  const e = new EmbedBuilder()
    .setTitle(title)
    .setDescription(`**[${track.title}](${track.url})**`)
    .addFields({ name: 'Duration', value: track.duration || '0:00', inline: true })
    .setColor(COLORS.primary);

  const thumb = safeThumb(track.thumbnail);
  if (thumb) e.setThumbnail(thumb);
  if (extra.position) e.addFields({ name: 'Position', value: `#${extra.position}`, inline: true });

  return e;
}

module.exports = { makeEmbed, trackEmbed };
