'use strict';

// Global EPIPE guard
process.on('uncaughtException', err => {
  if (err.code === 'EPIPE') return;
  console.error('[Uncaught Exception]', err);
});

require('dotenv').config();
const { Client, GatewayIntentBits, Events } = require('discord.js');
const { setRandomStatus, NAME }             = require('./personality');
const { handleFreeGames, handleDeals }       = require('./games');
const {
  play, skip, stop, pause, resume,
  showQueue, loop, nowPlaying, help,
  handleButton, getQueue,
} = require('./commands');

const PREFIX = '!';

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

  // ── Music commands ──────────────────────────────────────────────────────────
  if (message.content.startsWith(PREFIX)) {
    const [rawCmd, ...args] = message.content.slice(PREFIX.length).trim().split(/\s+/);
    const handler = COMMANDS[rawCmd.toLowerCase()];
    if (handler) {
      try {
        await handler(message, args);
      } catch (err) {
        console.error(`[Command: ${rawCmd}]`, err.message);
        message.reply({ content: 'Kyaa~! Something went wrong~ 🥺' }).catch(() => {});
      }
      return; // don't pass commands to chat handler
    }
  }

  // ── AI chat ─────────────────────────────────────────────────────────────────
  // Pass current track so Ayame is aware of what's playing
  const queue        = getQueue(message.guildId);
  const currentTrack = queue?.current ?? null;
  await handleChat(message, currentTrack).catch(err => console.error('[Chat]', err.message));
});

// ── Button interactions ───────────────────────────────────────────────────────

client.on(Events.InteractionCreate, async (interaction) => {
  if (!interaction.isButton()) return;
  if (!interaction.customId.startsWith('player_')) return;
  try {
    await handleButton(interaction);
  } catch (err) {
    console.error('[Button Error]', err.message);
    interaction.reply({ content: 'Kyaa~! Something went wrong~ 🥺', ephemeral: true }).catch(() => {});
  }
});

// ── Error ─────────────────────────────────────────────────────────────────────

client.on(Events.Error, err => console.error('[Client Error]', err));

if (!process.env.DISCORD_TOKEN) {
  console.error('❌ DISCORD_TOKEN is missing.');
  process.exit(1);
}

client.login(process.env.DISCORD_TOKEN);