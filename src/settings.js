'use strict';

// Ajustes por servidor compartidos por todo el bot (data/guilds.json).

const { config } = require('./config');
const { GuildSettings } = require('./store');
const { QueueStore } = require('./queueStore');
const { Playlists } = require('./playlists');

const DEFAULTS = Object.freeze({
  prefix:   config.prefix, // prefijo de comandos
  djRoleId: null,          // si hay rol DJ, los controles de todos quedan para DJs
  voteSkip: true,          // con 3 o más oyentes, !skip pide votos
  volume:   100,           // volumen por defecto (%)
  autoplay: false,         // al acabar la cola, seguir con canciones parecidas
  stay247:  false,         // se queda en el canal de voz aunque no suene nada
  sponsorBlock: true,      // salta las partes sin música de los videoclips
  alertsChannelId: null,   // canal de avisos (null = sin avisos)
  alertsEnabled:   true,   // pausa los avisos sin olvidar el canal (launcher)
  alertFreeGames:  true,   // juegos gratis de Epic
  alertDeals:      false,  // ofertas de CheapShark
  dealsMinDiscount: 75,    // % mínimo de descuento para avisar
  birthdayChannelId: null, // canal de felicitaciones (null = el de avisos)
  ttsChannelId: null,
  musicChannelId: null,    // canal de la música: comandos y mensajes solo ahí (null = cualquiera)      // canal cuyo texto se lee en voz (null = solo !tts)
});

const guildSettings = new GuildSettings(config.dataDir, DEFAULTS);

const queueStore = new QueueStore(config.dataDir);
const playlists  = new Playlists(config.dataDir);

module.exports = { guildSettings, queueStore, playlists, DEFAULTS };
