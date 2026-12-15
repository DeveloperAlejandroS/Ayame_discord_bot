'use strict';

// Comandos de grupo: !quedada, !remind, !birthday y !poll.

const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags } = require('discord.js');
const { getSocial, parseWhen, parseBirthday, RSVP } = require('./social');
const { errorEmbed, infoEmbed } = require('./ui');
const { COLORS } = require('./personality');
const { guildSettings } = require('./settings');
const { isAdmin } = require('./permissions');

const ts = (ms, style = 'R') => `<t:${Math.floor(ms / 1000)}:${style}>`;
const prefixOf = guildId => guildSettings.get(guildId).prefix;

function social(message) {
  const s = getSocial();
  if (!s) message.reply({ embeds: [errorEmbed('Not Ready', 'Give me a second, I\'m still waking up~ 🌸')] });
  return s;
}

// ── Quedadas ─────────────────────────────────────────────────────────────────

function mentionList(ev, answer) {
  const ids = Object.entries(ev.rsvp ?? {}).filter(([, a]) => a === answer).map(([id]) => `<@${id}>`);
  return ids.length ? ids.join(' ') : '—';
}

function eventEmbed(ev) {
  const title = ev.cancelled ? `~~${ev.title}~~ (cancelled)` : ev.title;
  return new EmbedBuilder()
    .setColor(ev.cancelled ? COLORS.error : ev.done ? COLORS.warning : COLORS.primary)
    .setAuthor({ name: '🎮 Meetup' })
    .setTitle(title.slice(0, 256))
    .setDescription(`📅 ${ts(ev.at, 'F')} (${ts(ev.at, 'R')})\nOrganized by <@${ev.creatorId}>`)
    .addFields(
      { name: '✅ Going', value: mentionList(ev, RSVP.yes), inline: true },
      { name: '⏰ Late', value: mentionList(ev, RSVP.late), inline: true },
      { name: '❌ Can\'t', value: mentionList(ev, RSVP.no), inline: true },
    )
    .setFooter({ text: ev.done ? 'This meetup already started' : 'I\'ll ping everyone 10 min before~ 🌸' });
}

function eventButtons(ev) {
  if (ev.done || ev.cancelled) return [];
  return [new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`event_yes_${ev.id}`).setEmoji('✅').setLabel('Going').setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId(`event_late_${ev.id}`).setEmoji('⏰').setLabel('Late').setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId(`event_no_${ev.id}`).setEmoji('❌').setLabel('Can\'t').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId(`event_cancel_${ev.id}`).setEmoji('🗑️').setStyle(ButtonStyle.Danger),
  )];
}

async function quedada(message, args) {
  const s = social(message);
  if (!s) return;
  const p = prefixOf(message.guildId);
  const sub = String(args[0] ?? '').toLowerCase();
  if (!args.length || sub === 'list' || sub === 'lista') {
    const list = s.events(message.guildId).filter(e => !e.done && !e.cancelled).sort((a, b) => a.at - b.at);
    if (!list.length) {
      return message.reply({ embeds: [infoEmbed('🎮 Meetups', `No meetups planned~\nCreate one: \`${p}meetup 21:00 Valorant\` · \`${p}meetup tomorrow 20:30 Minecraft\` · \`${p}meetup 2h LoL\``)] });
    }
    const lines = list.map(e => {
      const going = Object.values(e.rsvp).filter(a => a === RSVP.yes).length;
      return `**${e.title}** — ${ts(e.at, 'f')} (${ts(e.at)}) · ✅ ${going}`;
    });
    return message.reply({ embeds: [infoEmbed('🎮 Upcoming meetups', lines.join('\n'))] });
  }
  const when = parseWhen(args);
  if (!when) {
    return message.reply({ embeds: [errorEmbed('When~?', `Start with the time: \`${p}meetup 21:00 Valorant\`, \`${p}meetup tomorrow 20:30 Minecraft\` or \`${p}meetup 2h LoL\``)] });
  }
  const title = when.rest.join(' ').trim() || 'Game time';
  if (when.at - Date.now() > 30 * 86_400_000) {
    return message.reply({ embeds: [errorEmbed('Too Far', 'Meetups can be up to 30 days ahead~!')] });
  }
  let ev;
  try {
    ev = s.createEvent({ guildId: message.guildId, channelId: message.channel.id, creatorId: message.author.id, title: title.slice(0, 100), at: when.at });
  } catch (err) {
    return message.reply({ embeds: [errorEmbed('Too Many', err.message)] });
  }
  const sent = await message.reply({ embeds: [eventEmbed(ev)], components: eventButtons(ev) });
  const msgId = sent?.id ?? (await sent?.fetch?.().catch(() => null))?.id ?? null;
  if (msgId) s.updateEvent(ev.id, { messageId: msgId });
}

async function refreshEventMessage(client, ev) {
  if (!ev?.messageId) return;
  try {
    const ch = await client.channels.fetch(ev.channelId);
    const msg = await ch.messages.fetch(ev.messageId);
    await msg.edit({ embeds: [eventEmbed(ev)], components: eventButtons(ev) });
  } catch { /* borrado */ }
}

async function handleEventButton(interaction) {
  const s = getSocial();
  const m = /^event_(yes|late|no|cancel)_(.+)$/.exec(interaction.customId);
  const ev = m && s?.getEvent(m[2]);
  if (!ev || ev.done || ev.cancelled) {
    return interaction.reply({ embeds: [errorEmbed('Closed', 'This meetup is over~ 🌸')], flags: MessageFlags.Ephemeral });
  }
  if (m[1] === 'cancel') {
    if (interaction.user.id !== ev.creatorId && !isAdmin(interaction.member)) {
      return interaction.reply({ embeds: [errorEmbed('Not Yours', 'Only the organizer can cancel it~!')], flags: MessageFlags.Ephemeral });
    }
    const updated = s.updateEvent(ev.id, { cancelled: true, done: true });
    return interaction.update({ embeds: [eventEmbed(updated)], components: [] });
  }
  const updated = s.rsvp(ev.id, interaction.user.id, m[1]);
  return interaction.update({ embeds: [eventEmbed(updated)], components: eventButtons(updated) });
}

// ── Recordatorios ────────────────────────────────────────────────────────────

async function remind(message, args) {
  const s = social(message);
  if (!s) return;
  const p = prefixOf(message.guildId);
  const sub = String(args[0] ?? '').toLowerCase();
  if (!args.length || sub === 'list' || sub === 'lista') {
    const mine = s.reminders(message.author.id);
    if (!mine.length) {
      return message.reply({ embeds: [infoEmbed('⏰ Reminders', `You have no reminders~\n\`${p}remind 2h take out the laundry\` · \`${p}remind 21:30 call mom\` · \`${p}remind tomorrow 9:00 exam\``)] });
    }
    const lines = mine.map((r, i) => `**${i + 1}.** ${ts(r.at)} — ${r.text}`);
    return message.reply({ embeds: [infoEmbed('⏰ Your reminders', `${lines.join('\n')}\n\nDelete one: \`${p}remind delete <n>\``)] });
  }
  if (['delete', 'del', 'remove', 'borrar'].includes(sub)) {
    const removed = s.removeReminder(message.author.id, Number(args[1]));
    if (!removed) return message.reply({ embeds: [errorEmbed('Not Found', `Use \`${p}remind list\` to see the numbers~`)] });
    return message.reply({ embeds: [infoEmbed('🗑️ Deleted~', removed.text, 'warning')] });
  }
  const when = parseWhen(args);
  const text = when?.rest.join(' ').trim();
  if (!when || !text) {
    return message.reply({ embeds: [errorEmbed('Usage', `\`${p}remind 2h take out the laundry\` · \`${p}remind 21:30 call mom\` · \`${p}remind tomorrow 9:00 exam\``)] });
  }
  if (when.at - Date.now() > 365 * 86_400_000) return message.reply({ embeds: [errorEmbed('Too Far', 'Up to one year ahead~!')] });
  try {
    const r = s.addReminder({ guildId: message.guildId, channelId: message.channel.id, userId: message.author.id, text, at: when.at });
    return message.reply({ embeds: [infoEmbed('⏰ Got it~!', `I'll remind you ${ts(r.at)} (${ts(r.at, 'f')}):\n> ${r.text}`, 'success')] });
  } catch (err) {
    return message.reply({ embeds: [errorEmbed('Too Many', err.message)] });
  }
}

// ── Cumpleaños ───────────────────────────────────────────────────────────────

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const prettyDay = mmdd => `${Number(mmdd.slice(3))} ${MONTHS[Number(mmdd.slice(0, 2)) - 1]}`;

async function birthday(message, args) {
  const s = social(message);
  if (!s) return;
  const p = prefixOf(message.guildId);
  const sub = String(args[0] ?? 'list').toLowerCase();
  if (sub === 'set') {
    const mmdd = parseBirthday(args[1]);
    if (!mmdd) return message.reply({ embeds: [errorEmbed('Date~?', `Day and month: \`${p}birthday set 25/12\``)] });
    s.setBirthday(message.guildId, message.author.id, mmdd);
    return message.reply({ embeds: [infoEmbed('🎂 Saved~!', `Your birthday: **${prettyDay(mmdd)}**. I'll celebrate it here~ 🎉`, 'success')] });
  }
  if (sub === 'remove' || sub === 'delete') {
    s.setBirthday(message.guildId, message.author.id, null);
    return message.reply({ embeds: [infoEmbed('🎂 Forgotten~', 'I removed your birthday.', 'warning')] });
  }
  if (sub === 'channel') {
    if (!isAdmin(message.member)) return message.reply({ embeds: [errorEmbed('Admins Only', 'Only admins can pick the channel~!')] });
    const id = /\d{5,25}/.exec(args[1] ?? '')?.[0] ?? message.channel.id;
    guildSettings.set(message.guildId, { birthdayChannelId: id });
    return message.reply({ embeds: [infoEmbed('🎂 Channel set~!', `Birthday wishes go to <#${id}>`, 'success')] });
  }
  const map = s.birthdays(message.guildId);
  const now = new Date();
  const key = d => { // días hasta el próximo cumpleaños, para ordenar
    const [m, dd] = d.split('-').map(Number);
    const next = new Date(now.getFullYear(), m - 1, dd);
    if (next < new Date(now.getFullYear(), now.getMonth(), now.getDate())) next.setFullYear(now.getFullYear() + 1);
    return next.getTime();
  };
  const list = Object.entries(map).sort((a, b) => key(a[1]) - key(b[1]));
  if (!list.length) return message.reply({ embeds: [infoEmbed('🎂 Birthdays', `Nobody yet~ \`${p}birthday set 25/12\``)] });
  return message.reply({ embeds: [infoEmbed('🎂 Birthdays', list.map(([id, d]) => `**${prettyDay(d)}** — <@${id}>`).join('\n'))] });
}

// ── Encuestas (las nativas de Discord) ───────────────────────────────────────

/** "¿Pregunta? | opción 1 | opción 2" → { question, answers } o null. */
function parsePoll(text) {
  const parts = String(text ?? '').split('|').map(s => s.trim()).filter(Boolean);
  if (parts.length < 3) return null;
  const [question, ...answers] = parts;
  if (answers.length > 10) return null;
  return { question: question.slice(0, 300), answers: answers.map(a => a.slice(0, 55)) };
}

async function poll(message, args) {
  const p = prefixOf(message.guildId);
  let hours = 24;
  const a = [...args];
  const last = a[a.length - 1];
  const h = /^(\d{1,3})h$/i.exec(last ?? '');
  if (h) { hours = Math.min(768, Math.max(1, Number(h[1]))); a.pop(); }
  const parsed = parsePoll(a.join(' '));
  if (!parsed) {
    return message.reply({ embeds: [errorEmbed('Usage', `\`${p}poll What do we play? | Valorant | Minecraft | LoL\` (2-10 options, add \`2h\` at the end to close it sooner)`)] });
  }
  try {
    await message.channel.send({
      poll: {
        question: { text: parsed.question },
        answers: parsed.answers.map(text => ({ text })),
        duration: hours,
        allowMultiselect: false,
      },
    });
    if (message.isInteraction) return message.reply({ content: '📊', flags: MessageFlags.Ephemeral });
  } catch (err) {
    console.error('[poll]', err.message);
    return message.reply({ embeds: [errorEmbed('Oops', 'I couldn\'t create the poll~ 🥺 Do I have permission to send polls here?')] });
  }
}

// ── Lo que el reloj manda a Discord ──────────────────────────────────────────

function socialHandlers(client) {
  const send = async (channelId, payload) => {
    const ch = await client.channels.fetch(channelId).catch(() => null);
    if (ch?.isTextBased?.()) await ch.send(payload);
  };
  return {
    reminder: (r, late) => send(r.channelId, {
      content: `⏰ <@${r.userId}> reminder~!${late ? ' (sorry, I was asleep 🥺)' : ''}\n> ${r.text}`,
      allowedMentions: { users: [r.userId] },
    }),
    eventSoon: async ev => {
      const who = Object.entries(ev.rsvp).filter(([, a]) => a !== RSVP.no).map(([id]) => id);
      await send(ev.channelId, {
        content: `🎮 **${ev.title}** starts ${ts(ev.at)}~! ${who.map(id => `<@${id}>`).join(' ')} get ready 💕`,
        allowedMentions: { users: who },
      });
      await refreshEventMessage(client, ev);
    },
    eventStart: async ev => {
      const who = Object.entries(ev.rsvp).filter(([, a]) => a !== RSVP.no).map(([id]) => id);
      await send(ev.channelId, {
        content: `🔔 It's time for **${ev.title}**~! ${who.map(id => `<@${id}>`).join(' ')} 余だよ！ Let's go~ 🌸`,
        allowedMentions: { users: who },
      });
      await refreshEventMessage(client, ev);
    },
    birthdays: async (guildId, userIds) => {
      const cfg = guildSettings.get(guildId);
      const channelId = cfg.birthdayChannelId ?? cfg.alertsChannelId;
      if (!channelId) return;
      const guild = client.guilds.cache.get(guildId);
      const present = [];
      for (const id of userIds) {
        if (await guild?.members.fetch(id).catch(() => null)) present.push(id);
      }
      if (!present.length) return;
      await send(channelId, {
        content: `🎂🎉 Happy birthday ${present.map(id => `<@${id}>`).join(' & ')}~!! Otanjoubi omedetou from your oni 👹💕`,
        allowedMentions: { users: present },
      });
    },
  };
}

module.exports = {
  quedada, remind, birthday, poll, handleEventButton, socialHandlers,
  eventEmbed, eventButtons, parsePoll,
};
