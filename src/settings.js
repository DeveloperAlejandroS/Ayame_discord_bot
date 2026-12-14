'use strict';

// Ajustes por servidor compartidos por todo el bot (data/guilds.json).

const { config } = require('./config');
const { GuildSettings } = require('./store');

const DEFAULTS = Object.freeze({
  prefix:   config.prefix, // prefijo de comandos
  djRoleId: null,          // si hay rol DJ, los controles de todos quedan para DJs
  voteSkip: true,          // con 3 o más oyentes, !skip pide votos
  volume:   100,           // volumen por defecto (%)
});

const guildSettings = new GuildSettings(config.dataDir, DEFAULTS);

module.exports = { guildSettings, DEFAULTS };
