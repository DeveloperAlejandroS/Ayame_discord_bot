'use strict';

// Quién puede controlar la música.
//
// Sin rol DJ configurado, todos los que estén en el canal de voz del bot
// pueden usar los controles (como hasta ahora). Con rol DJ, los controles que
// afectan a todos (stop, volumen, seek, mover, borrar...) quedan para:
//   - quien tenga el rol DJ,
//   - quien tenga el permiso "Gestionar servidor",
//   - o quien esté solo con el bot en el canal.

const { PermissionFlagsBits } = require('discord.js');

function isAdmin(member) {
  return !!member?.permissions?.has?.(PermissionFlagsBits.ManageGuild);
}

function isDJ(member, settings) {
  if (isAdmin(member)) return true;
  return !!settings?.djRoleId && !!member?.roles?.cache?.has?.(settings.djRoleId);
}

/** Miembros humanos en el canal de voz del bot. */
function listenersOf(voiceChannel) {
  if (!voiceChannel?.members) return [];
  return [...voiceChannel.members.values()].filter(m => !m.user?.bot);
}

function canControl(member, settings, voiceChannel) {
  if (!settings?.djRoleId) return true;
  if (isDJ(member, settings)) return true;
  const listeners = listenersOf(voiceChannel);
  return listeners.length <= 1 && listeners.some(m => m.id === member?.id);
}

/**
 * Votos necesarios para saltar: la mitad (redondeando hacia arriba) de los
 * oyentes. Con 2 o menos oyentes basta con uno.
 */
function votesNeeded(listenerCount) {
  if (listenerCount <= 2) return 1;
  return Math.ceil(listenerCount / 2);
}

module.exports = { isAdmin, isDJ, canControl, listenersOf, votesNeeded };
