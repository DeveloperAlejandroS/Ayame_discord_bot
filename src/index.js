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
  exitWithLogs(1);
});

let logger = null;

/** Sale del proceso después de volcar el archivo de log. */
function exitWithLogs(code) {
  setTimeout(() => process.exit(code), 1000).unref();
  Promise.resolve(logger?.close()).finally(() => process.exit(code));
}

require('dotenv').config();
const { config } = require('./config');
const { Logger } = require('./logger');

// El logger va antes que todo lo demás para capturar también sus mensajes.
logger = new Logger(config.log).install();

const fs   = require('fs');
const { Client, GatewayIntentBits, Events, ChannelType, MessageFlags, PermissionFlagsBits, Options } = require('discord.js');
const { setRandomStatus, NAME, mentionReply } = require('./personality');
const {
  play, handleButton, handleHelpButton, handleSearchSelect, getQueue, allQueues, getLastTextChannelId, startRestoredQueue,
  musicChannelOf,
} = require('./commands');
const { PREFIX_COMMANDS: COMMANDS } = require('./registry');
const { registerGuildCommands, runSlashCommand, handleAutocomplete } = require('./slash');
const { guildSettings, queueStore, playlists } = require('./settings');
const { startApi, HttpError } = require('./api');
const bus                  = require('./bus');
const { FILTERS, getFilter } = require('./filters');
const { Alerts, setAlerts, getAlerts } = require('./alerts');
const { Social, setSocial, getSocial } = require('./social');
const { Stats, setStats } = require('./stats');
const { handleEventButton, socialHandlers } = require('./socialCommands');
const { handleTtsChannelMessage } = require('./funCommands');
const { YTDLP }            = require('./ytdlp');
const { getVersion, startAutoUpdate, updateYtdlp, isUpdating, repair: repairYtdlp } = require('./ytdlpUpdater');
const { youtubeHealth } = require('./youtubeHealth');
const MusicQueue = require('./MusicQueue');
const { getFfmpegVersion } = require('./ffmpeg');
const { History }          = require('./history');
const { version: VERSION } = require('../package.json');

if (!config.token) {
  console.error('❌ DISCORD_TOKEN is missing.');
  exitWithLogs(1);
  return;
}

const startedAt = Date.now();
let ytdlpVersion = null;
let api = null;

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
  // Con MessageContent, discord.js guarda en memoria todos los mensajes que ve
  // (hasta 200 por canal) y no los suelta nunca: en sesiones largas la RAM solo
  // sube. El bot no lee mensajes viejos de la caché (los busca por id), así que
  // se guardan 50 por canal y se borran los de más de 30 minutos.
  makeCache: Options.cacheWithLimits({
    ...Options.DefaultMakeCacheSettings,
    MessageManager: 50,
  }),
  sweepers: {
    ...Options.DefaultSweeperSettings,
    messages: { interval: 10 * 60, lifetime: 30 * 60 },
  },
});


// ── Ready ─────────────────────────────────────────────────────────────────────

client.once(Events.ClientReady, async () => {
  console.log(`🌸 ${NAME} ${VERSION} is online as ${client.user.tag}`);
  setRandomStatus(client);
  setInterval(() => setRandomStatus(client), 5 * 60 * 1000);

  getVersion().then(v => {
    ytdlpVersion = v;
    console.log(`[yt-dlp] Versión: ${v ?? 'no disponible'}`);
  });
  getFfmpegVersion().then(v => console.log(`[ffmpeg] Versión: ${v ?? 'no disponible'}`));
  // Bloqueo de YouTube en plena canción: actualizar yt-dlp ya y reintentar.
  MusicQueue.hooks.repair = async () => {
    const updated = await repairYtdlp();
    youtubeHealth.repaired(updated ? 'updated' : 'no-update');
    const v = await getVersion();
    if (v) ytdlpVersion = v;
    return updated;
  };
  if (config.ytdlp.autoUpdate) {
    startAutoUpdate({
      everyHours: config.ytdlp.updateEveryHours,
      isBusy: () => allQueues().some(q => q.current),
      onDone: async () => { const v = await getVersion(); if (v) ytdlpVersion = v; },
    });
  }
  if (config.api.enabled) await startLauncherApi();
  if (config.slashCommands) {
    for (const guild of client.guilds.cache.values()) await registerGuildCommands(guild);
  }
  await restoreSavedQueues();

  const alerts = new Alerts({ client, settings: guildSettings, dataDir: config.dataDir });
  setAlerts(alerts);
  alerts.start(config.alertsEveryHours);

  const social = new Social({ dataDir: config.dataDir, handlers: socialHandlers(client) });
  setSocial(social);
  social.start();
});

// ── Cola guardada ─────────────────────────────────────────────────────────────
// Cada cambio de cola se guarda en data/queues/. Al arrancar, si en el canal de
// voz de una cola guardada hay gente, se retoma sola; si no, queda para !restore.

let persistEnabled = true;
const persistSoon = ({ guildId }) => {
  if (!persistEnabled || !guildId) return;
  queueStore.saveSoon(guildId, () => getQueue(guildId)?.persistState());
};
for (const ev of ['queue', 'track', 'state', 'idle']) bus.on(ev, persistSoon);

// La posición también cambia sin eventos: se guarda cada 15 s mientras suena.
setInterval(() => {
  for (const q of allQueues()) if (q.current) persistSoon({ guildId: q.guildId });
}, 15_000).unref();

// ── Historial (GET /history) ──────────────────────────────────────────────────
// Cada canción se apunta al empezar a sonar (el evento 'track' sale justo ahí).
const history = new History({ dataDir: config.dataDir });
const stats = new Stats({ dataDir: config.dataDir });
setStats(stats);
bus.on('track', ({ guildId }) => {
  const track = getQueue(guildId)?.current;
  if (!track || track.trivia) return; // las del juego no cuentan
  try {
    stats.record(guildId, track);
  } catch (err) {
    console.error('[Stats]', err.message);
  }
  try {
    history.add({ guildId, guildName: client.guilds.cache.get(guildId)?.name ?? null, track });
  } catch (err) {
    console.error('[History]', err.message);
  }
});

async function restoreSavedQueues() {
  for (const guildId of queueStore.list()) {
    const saved = queueStore.load(guildId);
    const guild = client.guilds.cache.get(guildId);
    if (!saved || !guild) { if (!saved) queueStore.remove(guildId); continue; }
    if (getQueue(guildId)) continue;
    const voiceChannel = guild.channels.cache.get(saved.voiceChannelId);
    const textChannel  = musicChannelOf(guild) ?? guild.channels.cache.get(saved.textChannelId);
    const listeners = voiceChannel?.members?.filter(m => !m.user.bot).size ?? 0;
    if (!listeners || !canSend(textChannel, guild.members.me)) {
      console.log(`[Restore] Cola guardada en "${guild.name}" sin oyentes ahora; queda para !restore.`);
      continue;
    }
    const fakeMsg = {
      guildId, guild, channel: textChannel,
      author: { username: 'Ayame', bot: true },
      member: { voice: { channel: voiceChannel } },
      reply:  (d) => textChannel.send(d),
    };
    try {
      await startRestoredQueue(fakeMsg, voiceChannel, saved);
      console.log(`[Restore] Cola recuperada en "${guild.name}" (${(saved.tracks?.length ?? 0) + (saved.current ? 1 : 0)} canciones).`);
    } catch (err) {
      console.error(`[Restore] "${guild.name}":`, err.message);
    }
  }
}

client.on(Events.GuildCreate, guild => {
  if (config.slashCommands) registerGuildCommands(guild);
});

// ── Messages ──────────────────────────────────────────────────────────────────

client.on(Events.MessageCreate, async (message) => {
  if (message.author.bot) return;
  if (!message.guild) return;
  const { prefix } = guildSettings.get(message.guildId);
  if (!message.content.startsWith(prefix)) {
    // @Ayame sin comando: saluda o reacciona al tema
    if (client.user && message.mentions.users.has(client.user.id) && !message.mentions.everyone) {
      const text = message.content.replace(/<@!?\d+>/g, ' ').trim();
      if (text.length <= 200) message.reply({ content: mentionReply(text), allowedMentions: { repliedUser: false } }).catch(() => {});
      return;
    }
    handleTtsChannelMessage(message).catch(err => console.error('[TTS]', err.message));
    return;
  }

  const [rawCmd, ...args] = message.content.slice(prefix.length).trim().split(/\s+/);
  if (!rawCmd) return;
  const handler = COMMANDS[rawCmd.toLowerCase()];
  if (!handler) return;

  try {
    await handler(message, args);
  } catch (err) {
    console.error(`[Command: ${rawCmd}]`, err.message);
    message.reply({ content: 'Dododododo... something went wrong 🥺' }).catch(() => {});
  }
});

// ── Button interactions ───────────────────────────────────────────────────────

client.on(Events.InteractionCreate, async (interaction) => {
  if (!interaction.inGuild()) return;

  if (interaction.isAutocomplete()) return handleAutocomplete(interaction);

  try {
    if (interaction.isChatInputCommand()) return await runSlashCommand(interaction);
    if (interaction.isButton()) {
      if (interaction.customId.startsWith('player_')) return await handleButton(interaction);
      if (interaction.customId.startsWith('help_'))   return await handleHelpButton(interaction);
    }
    if (interaction.isButton() && interaction.customId.startsWith('event_')) {
      return await handleEventButton(interaction);
    }
    if (interaction.isStringSelectMenu() && interaction.customId.startsWith('search_')) {
      return await handleSearchSelect(interaction);
    }
  } catch (err) {
    console.error(`[Interaction: ${interaction.commandName ?? interaction.customId}]`, err.message);
    const payload = { content: 'Dododododo... something went wrong 🥺', flags: MessageFlags.Ephemeral };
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

const TRIGGER = require('path').join(process.cwd(), '.play-trigger');

function canSend(channel, me) {
  return channel?.type === ChannelType.GuildText &&
    channel.permissionsFor(me)?.has(PermissionFlagsBits.SendMessages);
}

function pickLauncherTarget(guildId) {
  const guilds = [...client.guilds.cache.values()];
  const wanted = guildId || config.launcher.guildId;
  const envGuild = wanted && client.guilds.cache.get(wanted);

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

    const preferred = [guildSettings.get(guild.id).musicChannelId, config.launcher.textChannelId, getLastTextChannelId(guild.id)]
      .map(id => id && guild.channels.cache.get(id))
      .find(c => canSend(c, me));
    const textChannel = preferred ?? guild.channels.cache.find(c => canSend(c, me));
    if (textChannel) return { guild, voiceChannel, textChannel };
  }
  return null;
}

/**
 * Reproduce una búsqueda pedida desde el launcher (API o .play-trigger).
 * @returns {Promise<{ ok: boolean, error?: string, guildId?: string }>}
 */
async function playFromLauncher(query, guildId) {
  console.log(`[Launcher] Petición: ${query}`);
  const target = pickLauncherTarget(guildId);
  if (!target) {
    const error = 'No hay ningún canal de voz con gente donde reproducir.';
    console.error(`[Launcher] ${error}`);
    return { ok: false, error };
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
  try {
    await play(fakeMsg, query.split(/\s+/));
    return { ok: true, guildId: guild.id };
  } catch (err) {
    console.error('[Launcher play]', err.message);
    return { ok: false, error: err.message, guildId: guild.id };
  }
}

// Compatibilidad con el launcher actual (Electron), que escribe .play-trigger.
let triggerBusy = false;
setInterval(async () => {
  if (triggerBusy || !client.isReady() || !fs.existsSync(TRIGGER)) return;
  triggerBusy = true;
  try {
    const query = fs.readFileSync(TRIGGER, 'utf8').trim();
    fs.unlinkSync(TRIGGER);
    if (query) await playFromLauncher(query);
  } catch (err) {
    console.error('[Trigger]', err.message);
  } finally {
    triggerBusy = false;
  }
}, 500);

// ── API local para el launcher ────────────────────────────────────────────────

function queueFor(guildId) {
  if (guildId) return getQueue(guildId);
  return allQueues().find(q => q.current) ?? allQueues()[0] ?? null;
}

function readyAlerts() {
  const a = getAlerts();
  if (!a) throw new HttpError(503, 'los avisos aún se están preparando; prueba en un momento');
  return a;
}
// Contadores de la sesión para el launcher.
const sessionStats = { songs: 0, skips: 0 };
bus.on('track', () => { sessionStats.songs++; });
bus.on('skip',  () => { sessionStats.skips++; });

// Ajustes de servidor que el launcher puede cambiar (lo mismo que !alerts).
const LAUNCHER_SETTINGS = {
  alertsChannelId:  v => v === null || (typeof v === 'string' && /^\d{5,25}$/.test(v)),
  musicChannelId:   v => v === null || (typeof v === 'string' && /^\d{5,25}$/.test(v)),
  alertFreeGames:   v => typeof v === 'boolean',
  alertDeals:       v => typeof v === 'boolean',
  dealsMinDiscount: v => Number.isInteger(v) && v >= 50 && v <= 95,
};

const apiAdapter = {
  health: async () => ({
    ok:        client.isReady(),
    version:   VERSION,
    uptimeSec: Math.round((Date.now() - startedAt) / 1000),
    user:      client.user?.tag ?? null,
    guilds:    client.guilds.cache.size,
    node:      process.version,
    ytdlp:     { path: YTDLP, version: ytdlpVersion, autoUpdate: config.ytdlp.autoUpdate, channel: config.ytdlp.channel },
    youtube:   youtubeHealth.snapshot(),
    ffmpeg:    await getFfmpegVersion(),
    pingMs:    client.isReady() && client.ws.ping >= 0 ? Math.round(client.ws.ping) : null,
    stats:     { ...sessionStats },
    alerts:    { nextRunAt: getAlerts()?.nextRunAt ?? null, lastRunAt: getAlerts()?.lastRunAt ?? null, everyHours: config.alertsEveryHours },
  }),

  updateYtdlp: async () => {
    if (isUpdating()) throw new HttpError(409, 'ya hay una actualización de yt-dlp en marcha');
    const result = await updateYtdlp();
    const version = await getVersion();
    if (version) ytdlpVersion = version;
    youtubeHealth.repaired(result.status);
    return { ok: ['updated', 'current', 'rolledback'].includes(result.status), version, message: result.message };
  },

  history: limit => history.list(limit),

  alerts: () => readyAlerts().overview(),

  checkAlerts: async () => {
    const a = readyAlerts();
    if (a.running) throw new HttpError(409, 'ya hay una revisión de avisos en marcha');
    await a.run({ force: true });
    return { ok: a.lastCheckOk, free: a.found.free.length, deals: a.found.deals.length };
  },

  alertsConfig: (guildId, patch) => readyAlerts().configure(guildId, patch),

  guilds: () => [...client.guilds.cache.values()].map(g => {
    const cfg = guildSettings.get(g.id);
    const me  = g.members.me;
    const textChannels = [...g.channels.cache.values()]
      .filter(c => c.type === ChannelType.GuildText || c.type === ChannelType.GuildAnnouncement)
      .filter(c => !me || c.permissionsFor(me)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages]))
      .sort((a, b) => a.rawPosition - b.rawPosition)
      .map(c => ({ id: c.id, name: c.name }));
    return {
      id: g.id,
      name: g.name,
      iconUrl: g.iconURL({ size: 64 }) ?? null,
      memberCount: g.memberCount,
      settings: {
        prefix: cfg.prefix, alertsChannelId: cfg.alertsChannelId, alertFreeGames: cfg.alertFreeGames,
        alertDeals: cfg.alertDeals, dealsMinDiscount: cfg.dealsMinDiscount, volume: cfg.volume, autoplay: cfg.autoplay,
      },
      textChannels,
    };
  }),

  updateSettings: (guildId, patch) => {
    if (!client.guilds.cache.has(guildId)) return { ok: false, error: 'El bot no está en ese servidor.' };
    const clean = {};
    for (const [key, value] of Object.entries(patch ?? {})) {
      const valid = LAUNCHER_SETTINGS[key];
      if (!valid) return { ok: false, error: `"${key}" no se puede cambiar desde el launcher.` };
      if (!valid(value)) return { ok: false, error: `Valor no válido para "${key}".` };
      clean[key] = value;
    }
    const chans = client.guilds.cache.get(guildId).channels.cache;
    if ((clean.alertsChannelId && !chans.has(clean.alertsChannelId)) || (clean.musicChannelId && !chans.has(clean.musicChannelId))) {
      return { ok: false, error: 'Ese canal no es de este servidor.' };
    }
    return { ok: true, settings: guildSettings.set(guildId, clean) };
  },

  runAlerts: async guildId => {
    const alerts = getAlerts();
    if (!alerts || !client.isReady()) return { ok: false, error: 'El bot aún no está conectado a Discord.' };
    const results = await alerts.run({ guildIds: guildId ? [guildId] : undefined });
    return { ok: true, results };
  },

  status: () => ({
    ready:  client.isReady(),
    queues: allQueues().map(q => ({ ...q.snapshot(), guildName: client.guilds.cache.get(q.guildId)?.name ?? null })),
  }),

  play: (query, guildId) => {
    if (!client.isReady()) return { ok: false, error: 'El bot aún no está conectado a Discord.' };
    return playFromLauncher(query, guildId);
  },

  control: (action, guildId, body = {}) => {
    const q = queueFor(guildId);
    if (!q?.current) return { ok: false, error: 'No hay nada sonando.' };
    const num = v => (Number.isFinite(Number(v)) ? Math.floor(Number(v)) : null);
    switch (action) {
      case 'skip':   q.skip();   break;
      case 'stop':   q.stop(); queueStore.remove(q.guildId); break; // parar a propósito = no recuperar
      case 'pause':  q.pause();  break;
      case 'resume': q.resume(); break;
      case 'replay': q.restartAt(0); break;
      case 'clear':  q.clear();  break;
      case 'volume': {
        const v = num(body.value);
        if (v === null || v < 0 || v > 200) return { ok: false, error: '"value" debe ir de 0 a 200.' };
        q.setVolume(v);
        guildSettings.set(q.guildId, { volume: v });
        break;
      }
      case 'seek': {
        const sec = num(body.seconds);
        const total = q.current.durationSec || 0;
        if (sec === null || sec < 0 || !total || sec >= total) return { ok: false, error: `"seconds" debe ir de 0 a ${Math.max(0, total - 1)}.` };
        q.restartAt(sec);
        break;
      }
      case 'remove':
        if (!q.remove(num(body.index))) return { ok: false, error: '"index" fuera de la cola.' };
        break;
      case 'move':
        if (!q.move(num(body.from), num(body.to))) return { ok: false, error: '"from"/"to" fuera de la cola.' };
        break;
      case 'filter':
        if (body.name != null && !getFilter(body.name)) return { ok: false, error: `"name" debe ser null o: ${Object.keys(FILTERS).join(', ')}.` };
        q.setFilter(body.name ?? null);
        break;
      case 'autoplay':
        q.autoplay = !!body.enabled;
        guildSettings.set(q.guildId, { autoplay: q.autoplay });
        break;
      case 'back':
        if (!q.back()) return { ok: false, error: 'No hay canción anterior.' };
        break;
      case 'loop': {
        const mode = body.mode;
        if (!['off', 'track', 'queue'].includes(mode)) return { ok: false, error: '"mode" debe ser off, track o queue.' };
        q.looping = mode === 'track';
        q.loopQueue = mode === 'queue';
        break;
      }
      case 'sleep': {
        const min = num(body.minutes);
        if (min === null || min < 0 || min > 720) return { ok: false, error: '"minutes" debe ir de 0 (quitar) a 720.' };
        q.setSleep(min ? min * 60_000 : null);
        break;
      }
    }
    return { ok: true, guildId: q.guildId, state: q.snapshot() };
  },
};

async function startLauncherApi() {
  try {
    api = await startApi({ host: config.api.host, port: config.api.port, bus, adapter: apiAdapter, logger });
    api.writeInfoFile(config.api.infoFile);
    console.log(`[API] Escuchando en http://${config.api.host}:${api.port} (token en ${config.api.infoFile})`);
  } catch (err) {
    console.error('[API] No se pudo arrancar:', err.message);
  }
}

// ── Apagado limpio ────────────────────────────────────────────────────────────
// Linux: el launcher envía SIGTERM. Windows no tiene SIGTERM entre procesos, así
// que el launcher escribe "shutdown" en la entrada estándar del bot. Si esa
// entrada se cierra es que el launcher murió, y el bot también se apaga.

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return; // npm puede reenviar la misma señal
  shuttingDown = true;
  console.log(`[Shutdown] ${signal} recibido, saliendo de los canales de voz...`);
  // Se guarda la cola ANTES de pararla, para retomarla al volver a arrancar.
  persistEnabled = false;
  for (const q of allQueues()) {
    try { queueStore.cancel(q.guildId); queueStore.save(q.persistState()); } catch (err) { console.error('[QueueStore]', err.message); }
  }
  for (const guild of client.guilds.cache.values()) {
    try { getQueue(guild.id)?.stop(); } catch {}
  }
  try { guildSettings.flush(); } catch (err) { console.error('[Store]', err.message); }
  try { playlists.flush(); } catch (err) { console.error('[Playlists]', err.message); }
  try { history.flush(); } catch (err) { console.error('[History]', err.message); }
  try { stats.flush(); } catch (err) { console.error('[Stats]', err.message); }
  try { getSocial()?.stop(); getSocial()?.flush(); } catch (err) { console.error('[Social]', err.message); }
  try { if (api) fs.rmSync(config.api.infoFile, { force: true }); } catch {}
  Promise.allSettled([api?.close(), client.destroy()])
    .finally(() => exitWithLogs(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT',  () => shutdown('SIGINT'));

if (config.launcher.fromLauncher) {
  require('readline').createInterface({ input: process.stdin })
    .on('line', line => { if (line.trim() === 'shutdown') shutdown('Stop del launcher'); })
    .on('close', () => shutdown('Cierre del launcher'));
}

// Sin sesión el bot no sirve de nada: se sale para que el launcher lo muestre.
client.login(config.token).catch(err => {
  if (shuttingDown) return;
  console.error('❌ No se pudo iniciar sesión en Discord:', err.message);
  exitWithLogs(1);
});
