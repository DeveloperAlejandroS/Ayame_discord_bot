'use strict';

// Comandos con barra (/play, /skip...): registro en Discord, ejecución y
// autocompletado. Los handlers son los mismos que los de prefijo: aquí se
// adapta la interacción para que parezca un mensaje.

const { MessageFlags } = require('discord.js');
const { BY_NAME, slashCommandData } = require('./registry');
const { getQueue } = require('./commands');
const { playlists } = require('./settings');
const { searchTracks, YT_URL_REGEX } = require('./resolver');

const DEFER_AFTER_MS     = 2000; // Discord da 3 s para la primera respuesta
const AUTOCOMPLETE_MS    = 2700;
const SEARCH_CACHE_TTL   = 10 * 60 * 1000;
const SEARCH_CACHE_MAX   = 300;

// ── Registro ─────────────────────────────────────────────────────────────────

/** Registra los comandos en un servidor (se ven al instante, al contrario que los globales). */
async function registerGuildCommands(guild) {
  try {
    await guild.commands.set(slashCommandData());
    console.log(`[Slash] ${BY_NAME.size} comandos registrados en "${guild.name}"`);
  } catch (err) {
    console.error(`[Slash] No se pudieron registrar en "${guild.name}": ${err.message}` +
      (err.code === 50001 ? ' (invita al bot con el permiso applications.commands)' : ''));
  }
}

// ── Adaptador interacción → mensaje ──────────────────────────────────────────

function truncate(text, max = 100) {
  const s = String(text);
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

/**
 * Objeto con la forma que usan los handlers de prefijo (reply, member, guild...).
 * La primera respuesta usa reply/editReply; las siguientes, followUp.
 */
function asMessage(interaction) {
  let first = null;     // { edit, delete } de la primera respuesta
  let deferring = null; // promesa de deferReply

  const timer = setTimeout(() => {
    if (!first && !interaction.replied) deferring = interaction.deferReply().catch(() => {});
  }, DEFER_AFTER_MS);

  const firstHandle = {
    edit:   p => interaction.editReply(p),
    delete: () => interaction.deleteReply(),
    fetch:  () => interaction.fetchReply(),
  };

  async function reply(payload) {
    if (typeof payload === 'string') payload = { content: payload };
    if (!first) {
      clearTimeout(timer);
      first = firstHandle;
      if (deferring) { await deferring; await interaction.editReply(payload); }
      else await interaction.reply(payload);
      return firstHandle;
    }
    return interaction.followUp(payload);
  }

  return {
    isInteraction: true,
    guildId: interaction.guildId,
    guild:   interaction.guild,
    channel: interaction.channel,
    member:  interaction.member,
    author:  interaction.user,
    mentions: { roles: { first: () => undefined } },
    reply,
    /** Si el handler no respondió, se cierra la interacción para que no quede "pensando". */
    async finish() {
      clearTimeout(timer);
      if (first) return;
      if (deferring) { await deferring; await interaction.editReply({ content: '✅' }).catch(() => {}); }
      else if (!interaction.replied) await interaction.reply({ content: '✅', flags: MessageFlags.Ephemeral }).catch(() => {});
    },
  };
}

async function runSlashCommand(interaction) {
  const def = BY_NAME.get(interaction.commandName);
  if (!def) return;
  const msg = asMessage(interaction);
  try {
    await def.run(msg, def.toArgs ? def.toArgs(interaction) : []);
  } finally {
    await msg.finish();
  }
}

// ── Autocompletado ───────────────────────────────────────────────────────────

const searchCache = new Map(); // query → { at, promise }

function cachedSearch(query, search = searchTracks) {
  const key = query.toLowerCase();
  const hit = searchCache.get(key);
  if (hit && Date.now() - hit.at < SEARCH_CACHE_TTL) return hit.promise;
  const promise = search(query).catch(err => {
    searchCache.delete(key); // no guardar fallos
    throw err;
  });
  searchCache.set(key, { at: Date.now(), promise });
  if (searchCache.size > SEARCH_CACHE_MAX) searchCache.delete(searchCache.keys().next().value);
  return promise;
}

/** Opciones para /play: resultados de YouTube con su duración. */
async function playChoices(value, search) {
  const q = value.trim();
  // Con un enlace (YouTube, Spotify, SoundCloud...) no hay nada que sugerir.
  if (q.length < 2 || YT_URL_REGEX.test(q) || /^(https?:\/\/|spotify:)/i.test(q)) return [];
  const tracks = await cachedSearch(q, search);
  return tracks.slice(0, 5).map(t => ({
    name:  truncate(`${t.title} (${t.duration})`),
    value: t.url,
  }));
}

/** Opciones para /remove y /move: las canciones de la cola. */
function queueChoices(queue, typed) {
  const filter = String(typed ?? '').trim().toLowerCase();
  return (queue?.tracks ?? [])
    .map((t, i) => ({ name: truncate(`${i + 1}. ${t.title}`), value: i + 1, title: t.title.toLowerCase() }))
    .filter(c => !filter || String(c.value).startsWith(filter) || c.title.includes(filter))
    .slice(0, 25)
    .map(({ name, value }) => ({ name, value }));
}

/** Opciones para /playlist: las playlists de quien escribe. */
function playlistChoices(lists, typed) {
  const filter = String(typed ?? '').trim().toLowerCase();
  return lists
    .filter(l => !filter || l.name.toLowerCase().includes(filter))
    .slice(0, 25)
    .map(l => ({ name: truncate(`${l.name} (${l.count})`), value: l.name }));
}

function withTimeout(promise, ms, fallback) {
  return Promise.race([promise, new Promise(r => setTimeout(() => r(fallback), ms))]);
}

async function handleAutocomplete(interaction) {
  const focused = interaction.options.getFocused(true);
  let choices = [];
  try {
    if (interaction.commandName === 'play' && focused.name === 'query') {
      choices = await withTimeout(playChoices(String(focused.value)), AUTOCOMPLETE_MS, []);
    } else if (interaction.commandName === 'playlist' && focused.name === 'name') {
      choices = playlistChoices(playlists.list(interaction.user.id), focused.value);
    } else if (['remove', 'move'].includes(interaction.commandName)) {
      choices = queueChoices(getQueue(interaction.guildId), focused.value);
    }
  } catch (err) {
    console.debug('[Autocomplete]', err.message);
  }
  await interaction.respond(choices).catch(() => {}); // si ya caducó, no pasa nada
}

module.exports = {
  registerGuildCommands, runSlashCommand, handleAutocomplete,
  // para tests
  asMessage, playChoices, queueChoices, playlistChoices, cachedSearch, truncate,
};
