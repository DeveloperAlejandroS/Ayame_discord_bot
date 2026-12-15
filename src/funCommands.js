'use strict';

// Comandos de diversión: !trivia (adivina la canción), !wrapped y !tts.

const { EmbedBuilder, MessageFlags } = require('discord.js');
const c = require('./commands');
const { searchTracks, shuffle: shuffleArray } = require('./resolver');
const { prefetchStreamUrl } = require('./MusicQueue');
const { getStats } = require('./stats');
const { splitTitle, judge, clipStart } = require('./trivia');
const { Speaker, cleanText } = require('./tts');
const { errorEmbed, infoEmbed, linkText } = require('./ui');
const { COLORS, reply } = require('./personality');
const { guildSettings } = require('./settings');
const { isAdmin } = require('./permissions');
const { config } = require('./config');

const prefixOf = guildId => guildSettings.get(guildId).prefix;
const sleepMs = ms => new Promise(r => setTimeout(r, ms));

// ── Adivina la canción ───────────────────────────────────────────────────────

const ROUND_MS = 30_000;
const DEFAULT_SOURCES = ['top hits 2010s', 'éxitos en español', 'clásicos del rock', 'reggaeton clásicos', 'anime openings'];

/** guildId → { stop: boolean, scores: Map<userId, number> } */
const games = new Map();

function waitTrackStart(q, ms) {
  return new Promise(resolve => {
    const onStart = t => { clearTimeout(timer); resolve(t); };
    const timer = setTimeout(() => { q.off('trackStart', onStart); resolve(null); }, ms);
    q.once('trackStart', onStart);
  });
}

function scoreboard(scores) {
  const rows = [...scores.entries()].sort((a, b) => b[1] - a[1]);
  if (!rows.length) return 'Nobody scored~ 🥺';
  const medal = ['🥇', '🥈', '🥉'];
  return rows.map(([id, pts], i) => `${medal[i] ?? '▫️'} <@${id}> — **${pts}**`).join('\n');
}

async function pickTracks(guildId, rounds, query) {
  let pool = [];
  let source;
  if (query) {
    source = `"${query}"`;
    pool = await searchTracks(query, Math.min(25, rounds * 3), 25_000).catch(() => []);
  } else {
    const mine = getStats()?.topTracks(guildId, 80) ?? [];
    if (mine.length >= rounds * 2) {
      source = 'your server\'s most played songs';
      pool = mine;
    } else {
      const q = DEFAULT_SOURCES[Math.floor(Math.random() * DEFAULT_SOURCES.length)];
      source = `"${q}"`;
      pool = await searchTracks(q, 25, 25_000).catch(() => []);
    }
  }
  // Fuera directos, cortes muy cortos y mezclas de 1 hora.
  pool = pool.filter(t => !t.durationSec || (t.durationSec >= 90 && t.durationSec <= 600));
  shuffleArray(pool);
  return { tracks: pool.slice(0, rounds), source };
}

async function trivia(message, args) {
  const p = prefixOf(message.guildId);
  const game = games.get(message.guildId);
  const sub = String(args[0] ?? '').toLowerCase();

  if (sub === 'stop') {
    if (!game) return message.reply({ embeds: [errorEmbed('No Game', 'There\'s no game running~')] });
    game.stop = true;
    return message.reply({ embeds: [infoEmbed('🛑 Stopping~', 'The game ends after this round.', 'warning')] });
  }
  if (game) return message.reply({ embeds: [errorEmbed('Already Playing', `A game is already running~ \`${p}trivia stop\` to end it.`)] });

  const voiceChannel = message.member?.voice?.channel;
  if (!voiceChannel) return message.reply({ embeds: [errorEmbed('Not in Voice', reply('noVoice'))] });
  const existing = c.getQueue(message.guildId);
  if (existing?.current) {
    return message.reply({ embeds: [errorEmbed('Music Playing', `Stop the music first (\`${p}stop\`) and we play~! 🎮`)] });
  }

  let rounds = 5;
  const a = [...args];
  if (/^\d+$/.test(a[0] ?? '')) rounds = Math.max(3, Math.min(20, Number(a.shift())));
  const query = a.join(' ').trim();

  const state = { stop: false, scores: new Map() };
  games.set(message.guildId, state);
  let q = null;
  let saved = null;
  try {
    const intro = await message.reply({ embeds: [infoEmbed('🎵 Guess the song~!', 'Picking songs... 🌸')] });
    const { tracks, source } = await pickTracks(message.guildId, rounds, query);
    if (tracks.length < 3) {
      const payload = { embeds: [errorEmbed('No Songs', 'I couldn\'t find enough songs~ 🥺 Try another topic!')] };
      await (intro?.edit ? intro.edit(payload) : message.reply(payload));
      return;
    }
    const ch = message.channel;
    await ch.send({ embeds: [new EmbedBuilder()
      .setColor(COLORS.primary)
      .setAuthor({ name: '🎵 Guess the song~!' })
      .setDescription([
        `**${tracks.length} rounds** with ${source}.`,
        'Type the **song title** in this chat: **2 points**.',
        'Only the artist: **1 point**. Each round lasts 30 s.',
        `\`${p}trivia stop\` to end it. Ready~? 余だよ！`,
      ].join('\n'))] });

    q = await c.ensureQueue(message, voiceChannel);
    saved = { autoplay: q.autoplay, looping: q.looping, loopQueue: q.loopQueue, sponsorBlock: q.sponsorBlock };
    q.autoplay = false; q.looping = false; q.loopQueue = false; q.sponsorBlock = false;

    for (let i = 0; i < tracks.length && !state.stop; i++) {
      const track = { ...tracks[i], trivia: true, requester: 'Trivia 🎮', requesterId: null };
      const answer = splitTitle(track.title);
      if (tracks[i + 1]) prefetchStreamUrl(tracks[i + 1].url);

      await ch.send({ embeds: [infoEmbed(`🎧 Round ${i + 1}/${tracks.length}`, 'Listen~! What song is this? 🎶')] });
      q._startAtSec = clipStart(track.durationSec);
      const started = waitTrackStart(q, 25_000);
      await q.enqueue(track);
      if (!(await started)) {
        await ch.send({ embeds: [errorEmbed('Skipped', 'That song didn\'t load~ next one! 🥺')] });
        if (q.current) q.skip();
        continue;
      }

      let artistBy = null;
      const winner = await new Promise(resolve => {
        const collector = ch.createMessageCollector({ time: ROUND_MS, filter: m => !m.author.bot && !m.content.startsWith(p) });
        collector.on('collect', m => {
          const hit = judge(m.content, answer);
          if (hit === 'song') {
            collector.stop('won');
            resolve(m.author.id);
          } else if (hit === 'artist' && !artistBy) {
            artistBy = m.author.id;
            m.react('🎤').catch(() => {});
          }
        });
        collector.on('end', (_, why) => { if (why !== 'won') resolve(null); });
      });

      if (winner) state.scores.set(winner, (state.scores.get(winner) ?? 0) + 2);
      if (artistBy && artistBy !== winner) state.scores.set(artistBy, (state.scores.get(artistBy) ?? 0) + 1);
      if (q.current) q.skip();

      const who = winner ? `🎉 <@${winner}> got it~! **+2**` : '⏰ Time\'s up~!';
      const art = artistBy && artistBy !== winner ? `\n🎤 <@${artistBy}> knew the artist: **+1**` : '';
      await ch.send({ embeds: [new EmbedBuilder()
        .setColor(winner ? COLORS.success : COLORS.warning)
        .setAuthor({ name: `Round ${i + 1}/${tracks.length}` })
        .setDescription(`${who}${art}\nIt was **${linkText(track.title, track.url)}**`)
        .setThumbnail(track.thumbnail || null)] });
      await sleepMs(3000);
    }

    await ch.send({ embeds: [new EmbedBuilder()
      .setColor(COLORS.primary)
      .setAuthor({ name: '🏆 Final scores' })
      .setDescription(scoreboard(state.scores))
      .setFooter({ text: 'Otsunakiri~! おつなきりー！' })] });
  } catch (err) {
    console.error('[trivia]', err.message);
    message.channel.send({ embeds: [errorEmbed('Oops', 'The game broke~ 🥺')] }).catch(() => {});
  } finally {
    games.delete(message.guildId);
    if (q && saved) Object.assign(q, saved);
  }
}

// ── Wrapped ──────────────────────────────────────────────────────────────────

const DAYS = ['Sundays', 'Mondays', 'Tuesdays', 'Wednesdays', 'Thursdays', 'Fridays', 'Saturdays'];

function hoursText(sec) {
  const h = sec / 3600;
  return h >= 10 ? `${Math.round(h)} h` : `${h.toFixed(1)} h`;
}

function wrappedEmbed(s, guildName) {
  const e = new EmbedBuilder()
    .setColor(COLORS.primary)
    .setAuthor({ name: `🎁 ${guildName ?? 'Server'} Wrapped — ${s.label}` });
  if (!s.plays) return e.setDescription('No music yet in this period~ Play something! 🎶');
  const songs = s.topSongs.map((t, i) => `**${i + 1}.** ${linkText(t.title, t.url)} — ${t.plays}×`).join('\n');
  const djs = s.topPeople.length
    ? s.topPeople.slice(0, 3).map((p, i) => `${['🥇', '🥈', '🥉'][i]} <@${p.id}> — ${p.plays} songs`).join('\n')
    : '—';
  return e
    .setDescription(`🎶 **${s.plays}** songs · ⏱️ **${hoursText(s.seconds)}** of music · 💿 **${s.uniqueSongs}** different songs`)
    .addFields(
      { name: '🔥 Top songs', value: songs || '—' },
      { name: '🎧 Top DJs', value: djs, inline: true },
      { name: '🕘 Favorite time', value: s.topHour === null ? '—' : `${String(s.topHour).padStart(2, '0')}:00 – ${String((s.topHour + 1) % 24).padStart(2, '0')}:00\non ${DAYS[s.topDay]}`, inline: true },
    )
    .setFooter({ text: 'Ayame counts every song since this feature arrived~ 🌸' });
}

function wrapped(message, args) {
  const stats = getStats();
  if (!stats) return message.reply({ embeds: [errorEmbed('Not Ready', 'Give me a second~ 🌸')] });
  const arg = String(args[0] ?? '').toLowerCase();
  const period = ['month', 'mes'].includes(arg) ? 'month' : ['all', 'todo', 'siempre'].includes(arg) ? 'all' : 'year';
  return message.reply({ embeds: [wrappedEmbed(stats.summary(message.guildId, period), message.guild?.name)] });
}

// ── Texto a voz ──────────────────────────────────────────────────────────────

const speakers = new Map(); // guildId → Speaker

function speakerFor(guildId) {
  let s = speakers.get(guildId);
  if (!s) {
    s = new Speaker(() => c.getQueue(guildId), { engine: config.tts.engine, lang: config.tts.lang });
    speakers.set(guildId, s);
  }
  return s;
}

async function speak(message, text) {
  const voiceChannel = message.member?.voice?.channel;
  if (!voiceChannel) return { error: reply('noVoice') };
  const q = c.getQueue(message.guildId);
  if (q?.voiceChannelId && q.voiceChannelId !== voiceChannel.id && q.current) {
    return { error: 'I\'m in another voice channel~ Join me there 🎀' };
  }
  await c.ensureQueue(message, voiceChannel);
  const name = message.member?.displayName ?? message.author.username;
  const clean = cleanText(text, id => message.guild?.members.cache.get(id)?.displayName);
  if (!clean) return { error: 'Nothing to read~' };
  const ok = speakerFor(message.guildId).say(`${name} dice: ${clean}`);
  return ok ? { ok: true } : { error: 'Too many messages waiting, slow down~ 🥺' };
}

async function tts(message, args) {
  const p = prefixOf(message.guildId);
  const sub = String(args[0] ?? '').toLowerCase();
  if (sub === 'channel' || sub === 'canal') {
    if (!isAdmin(message.member)) return message.reply({ embeds: [errorEmbed('Admins Only', 'Only admins can set the TTS channel~!')] });
    const off = ['off', 'no'].includes(String(args[1] ?? '').toLowerCase());
    const id = off ? null : (/\d{5,25}/.exec(args[1] ?? '')?.[0] ?? message.channel.id);
    guildSettings.set(message.guildId, { ttsChannelId: id });
    return message.reply({ embeds: [infoEmbed('🗣️ TTS channel',
      id ? `I'll read aloud what people in my voice channel write in <#${id}>~` : 'Auto-reading is off. Use `' + p + 'tts <text>`.',
      id ? 'success' : 'warning')] });
  }
  if (sub === 'stop' || sub === 'skip') {
    speakers.get(message.guildId)?.stop();
    return message.reply({ embeds: [infoEmbed('🤐 Quiet~', 'Stopped reading.', 'warning')] });
  }
  const text = args.join(' ').trim();
  if (!text) {
    return message.reply({ embeds: [infoEmbed('🗣️ Text to speech',
      `\`${p}tts <text>\` reads it in voice.\n\`${p}tts channel #channel\` reads everything written there (admins), \`${p}tts channel off\` to turn it off.`)] });
  }
  const r = await speak(message, text);
  if (r.error) return message.reply({ embeds: [errorEmbed('TTS', r.error)] });
  if (message.isInteraction) return message.reply({ content: '🗣️', flags: MessageFlags.Ephemeral });
  return message.react?.('🗣️').catch(() => {});
}

/** Mensaje normal en el canal de TTS: se lee si el autor está en voz con Ayame. */
async function handleTtsChannelMessage(message) {
  const cfg = guildSettings.get(message.guildId);
  if (!cfg.ttsChannelId || message.channel.id !== cfg.ttsChannelId) return false;
  if (message.content.startsWith(cfg.prefix)) return false;
  const q = c.getQueue(message.guildId);
  const voice = message.member?.voice?.channel;
  if (!voice || (q?.voiceChannelId && q.voiceChannelId !== voice.id)) return false;
  const r = await speak(message, message.content);
  return !!r.ok;
}

module.exports = { trivia, wrapped, tts, handleTtsChannelMessage, wrappedEmbed, scoreboard };
