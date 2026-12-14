'use strict';

// ── Errores globales ──────────────────────────────────────────────────────────
// Los rechazos de promesas (normalmente errores de la API de Discord) se
// registran sin tumbar el bot. Una excepción síncrona no capturada es un bug
// real: se registra y se sale con código 1 para que el launcher lo muestre, en
// lugar de seguir funcionando en un estado inconsistente.
process.on('unhandledRejection', err => {
  console.error('[Unhandled Rejection]', err?.message ?? err);
});
process.on('uncaughtException', err => {
  if (err.code === 'EPIPE') return; // cierre normal de tuberías al saltar/parar
  console.error('[Uncaught Exception]', err);
  process.exit(1);
});

require('dotenv').config();
const fs   = require('fs');
const path = require('path');
const { Client, GatewayIntentBits, Events, ChannelType, MessageFlags, PermissionFlagsBits } = require('discord.js');
const { setRandomStatus, NAME }       = require('./personality');
const { handleFreeGames, handleDeals } = require('./games');
const {
  play, skip, stop, pause, resume,
  showQueue, loop, shuffle, nowPlaying, help,
  handleButton, getQueue, getLastTextChannelId,
} = require('./commands');

const PREFIX = '!';

if (!process.env.DISCORD_TOKEN) {
  console.error('❌ DISCORD_TOKEN is missing.');
  process.exit(1);
}

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
});

const COMMANDS = {
  play, skip, stop, pause, resume,
  queue:      showQueue,
  loop,
  shuffle,
  np:         nowPlaying,
  nowplaying: nowPlaying,
  help,
  freegames: handleFreeGames,
  deals:     handleDeals,
};

// ── Ready ─────────────────────────────────────────────────────────────────────

client.once(Events.ClientReady, () => {
  console.log(`🌸 ${NAME} is online as ${client.user.tag}`);
  setRandomStatus(client);
  setInterval(() => setRandomStatus(client), 5 * 60 * 1000);
});

// ── Messages ──────────────────────────────────────────────────────────────────

client.on(Events.MessageCreate, async (message) => {
  if (message.author.bot) return;
  if (!message.guild) return;
  if (!message.content.startsWith(PREFIX)) return;

  const [rawCmd, ...args] = message.content.slice(PREFIX.length).trim().split(/\s+/);
  const handler = COMMANDS[rawCmd.toLowerCase()];
  if (!handler) return;

  try {
    await handler(message, args);
  } catch (err) {
    console.error(`[Command: ${rawCmd}]`, err.message);
    message.reply({ content: 'Kyaa~! Something went wrong~ 🥺' }).catch(() => {});
  }
});

// ── Button interactions ───────────────────────────────────────────────────────

client.on(Events.InteractionCreate, async (interaction) => {
  if (!interaction.isButton()) return;
  if (!interaction.customId.startsWith('player_')) return;
  try {
    await handleButton(interaction);
  } catch (err) {
    console.error('[Button Error]', err.message);
    const payload = { content: 'Kyaa~! Something went wrong~ 🥺', flags: MessageFlags.Ephemeral };
    const send = interaction.deferred || interaction.replied
      ? interaction.followUp(payload)
      : interaction.reply(payload);
    send.catch(() => {});
  }
});

// ── Error ─────────────────────────────────────────────────────────────────────

client.on(Events.Error, err => console.error('[Client Error]', err));

// ── Petición de canción desde el launcher (.play-trigger) ─────────────────────
// El launcher escribe la búsqueda en este archivo, en la carpeta del bot.
// Destino: LAUNCHER_GUILD_ID / LAUNCHER_TEXT_CHANNEL_ID del .env si existen;
// si no, el servidor donde el bot ya está en voz, y si no, el último donde se
// usó !play.

const TRIGGER = path.join(process.cwd(), '.play-trigger');

function canSend(channel, me) {
  return channel?.type === ChannelType.GuildText &&
    channel.permissionsFor(me)?.has(PermissionFlagsBits.SendMessages);
}

function pickLauncherTarget() {
  const guilds = [...client.guilds.cache.values()];
  const envGuild = process.env.LAUNCHER_GUILD_ID && client.guilds.cache.get(process.env.LAUNCHER_GUILD_ID);

  const ordered = envGuild ? [envGuild] : [
    ...guilds.filter(g => getQueue(g.id)),                   // ya sonando
    ...guilds.filter(g => g.members.me?.voice?.channel),     // ya en voz
    ...guilds.filter(g => getLastTextChannelId(g.id)),       // último !play
    ...guilds,
  ];

  for (const guild of new Set(ordered)) {
    const me = guild.members.me;
    const voiceChannel = me?.voice?.channel
      ?? guild.channels.cache.find(c =>
        c.type === ChannelType.GuildVoice && c.members.some(m => !m.user.bot));
    if (!voiceChannel) continue;

    const preferred = [process.env.LAUNCHER_TEXT_CHANNEL_ID, getLastTextChannelId(guild.id)]
      .map(id => id && guild.channels.cache.get(id))
      .find(c => canSend(c, me));
    const textChannel = preferred ?? guild.channels.cache.find(c => canSend(c, me));
    if (textChannel) return { guild, voiceChannel, textChannel };
  }
  return null;
}

let triggerBusy = false;
setInterval(async () => {
  if (triggerBusy || !client.isReady() || !fs.existsSync(TRIGGER)) return;
  triggerBusy = true;
  try {
    const query = fs.readFileSync(TRIGGER, 'utf8').trim();
    fs.unlinkSync(TRIGGER);
    if (!query) return;
    console.log(`[Launcher] Play trigger: ${query}`);

    const target = pickLauncherTarget();
    if (!target) {
      console.error('[Launcher] No hay ningún canal de voz con gente donde reproducir.');
      return;
    }
    const { guild, voiceChannel, textChannel } = target;
    const fakeMsg = {
      guildId: guild.id,
      guild,
      channel: textChannel,
      author:  { username: 'Launcher', bot: false },
      member:  { voice: { channel: voiceChannel } },
      reply:   (d) => textChannel.send(d),
    };
    await play(fakeMsg, query.split(/\s+/)).catch(e => console.error('[Launcher play]', e.message));
  } catch (err) {
    console.error('[Trigger]', err.message);
  } finally {
    triggerBusy = false;
  }
}, 500);

// ── Apagado limpio ────────────────────────────────────────────────────────────
// Linux: el launcher envía SIGTERM. Windows no tiene SIGTERM entre procesos, así
// que el launcher escribe "shutdown" en la entrada estándar del bot. Si esa
// entrada se cierra es que el launcher murió, y el bot también se apaga.

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return; // npm puede reenviar la misma señal
  shuttingDown = true;
  console.log(`[Shutdown] ${signal} recibido, saliendo de los canales de voz...`);
  for (const guild of client.guilds.cache.values()) {
    try { getQueue(guild.id)?.stop(); } catch {}
  }
  client.destroy().finally(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT',  () => shutdown('SIGINT'));

if (process.env.AYAME_LAUNCHER === '1') {
  require('readline').createInterface({ input: process.stdin })
    .on('line', line => { if (line.trim() === 'shutdown') shutdown('Stop del launcher'); })
    .on('close', () => shutdown('Cierre del launcher'));
}

// Sin sesión el bot no sirve de nada: se sale para que el launcher lo muestre.
client.login(process.env.DISCORD_TOKEN).catch(err => {
  if (shuttingDown) return;
  console.error('❌ No se pudo iniciar sesión en Discord:', err.message);
  process.exit(1);
});
