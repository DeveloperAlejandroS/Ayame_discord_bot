'use strict';

// Registro único de comandos. Cada comando se escribe una vez y sirve para el
// prefijo (!play) y para la barra (/play). Para la barra, `toArgs` convierte
// las opciones de Discord en la misma lista de argumentos que da el prefijo.

const { SlashCommandBuilder, PermissionFlagsBits, InteractionContextType, ChannelType } = require('discord.js');
const c = require('./commands');
const { handleFreeGames, handleDeals } = require('./games');
const { FILTERS } = require('./filters');
const social = require('./socialCommands');
const fun = require('./funCommands');

const str  = (i, n) => i.options.getString(n) ?? undefined;
const int  = (i, n) => i.options.getInteger(n) ?? undefined;
const defined = (...xs) => xs.filter(x => x !== undefined && x !== null).map(String);

/**
 * @typedef {object} CommandDef
 * @property {string}   name
 * @property {string[]} [aliases]
 * @property {Function} run              handler(messageLike, args)
 * @property {string}   description      texto de la barra (máx. 100)
 * @property {(b: SlashCommandBuilder) => void} [options]
 * @property {(i: import('discord.js').ChatInputCommandInteraction) => string[]} [toArgs]
 */

/** @type {CommandDef[]} */
const COMMAND_DEFS = [
  {
    name: 'play', aliases: ['p'], run: c.play,
    description: 'Play a song, URL or playlist',
    options: b => b
      .addStringOption(o => o.setName('query').setDescription('Song name, YouTube URL or playlist').setRequired(true).setAutocomplete(true).setMaxLength(500))
      .addBooleanOption(o => o.setName('shuffle').setDescription('Shuffle the playlist')),
    toArgs: i => [...str(i, 'query').split(/\s+/), ...(i.options.getBoolean('shuffle') ? ['shuffle'] : [])],
  },
  { name: 'skip', aliases: ['s'], run: c.skip, description: 'Skip the song (votes with 3+ listeners)' },
  { name: 'forceskip', aliases: ['fs'], run: c.forceSkip, description: 'Skip without voting (DJ)' },
  { name: 'stop', aliases: ['leave'], run: c.stop, description: 'Stop, clear the queue and leave' },
  { name: 'pause', run: c.pause, description: 'Pause the music' },
  { name: 'resume', run: c.resume, description: 'Resume the music' },
  { name: 'queue', aliases: ['q'], run: c.showQueue, description: 'Show the queue' },
  { name: 'np', aliases: ['nowplaying'], run: c.nowPlaying, description: 'Show the current song with buttons' },
  {
    name: 'loop', run: c.loop,
    description: 'Repeat the song or the whole queue',
    options: b => b.addStringOption(o => o.setName('mode').setDescription('What to repeat').addChoices(
      { name: '🔂 This song', value: 'song' }, { name: '🔁 Whole queue', value: 'queue' }, { name: '❌ Off', value: 'off' },
    )),
    toArgs: i => defined(str(i, 'mode')),
  },
  { name: 'back', aliases: ['prev', 'previous'], run: c.back, description: 'Go back to the previous song' },
  {
    name: 'search', run: c.search,
    description: 'Search YouTube and pick from 5 results',
    options: b => b.addStringOption(o => o.setName('query').setDescription('Song name').setRequired(true).setMaxLength(200)),
    toArgs: i => str(i, 'query').split(/\s+/),
  },
  {
    name: 'sleep', run: c.sleep,
    description: 'Stop the music after a while (30m, 1h...)',
    options: b => b.addStringOption(o => o.setName('time').setDescription('30m, 1h, 1h30m or off').setMaxLength(12)),
    toArgs: i => defined(str(i, 'time')),
  },
  { name: 'grab', aliases: ['save'], run: c.grab, description: 'DM yourself the current song' },
  {
    name: '247', run: c.stay247,
    description: 'Stay in voice 24/7 even with nothing playing',
    options: b => b.addBooleanOption(o => o.setName('enabled').setDescription('On or off')),
    toArgs: i => {
      const v = i.options.getBoolean('enabled');
      return v === null ? [] : [v ? 'on' : 'off'];
    },
  },
  {
    name: 'sponsorblock', run: c.sponsorblockCmd,
    description: 'Skip intros and talking in music videos',
    options: b => b.addBooleanOption(o => o.setName('enabled').setDescription('On or off')),
    toArgs: i => {
      const v = i.options.getBoolean('enabled');
      return v === null ? [] : [v ? 'on' : 'off'];
    },
  },
  { name: 'shuffle', run: c.shuffle, description: 'Shuffle the queue' },
  {
    name: 'volume', aliases: ['vol'], run: c.volume,
    description: 'Show or set the volume (0-200)',
    options: b => b.addIntegerOption(o => o.setName('value').setDescription('0 to 200').setMinValue(0).setMaxValue(200)),
    toArgs: i => defined(int(i, 'value')),
  },
  {
    name: 'seek', run: c.seek,
    description: 'Jump to a point in the song',
    options: b => b.addStringOption(o => o.setName('time').setDescription('1:30, 90, +15 or -10').setRequired(true).setMaxLength(12)),
    toArgs: i => defined(str(i, 'time')),
  },
  { name: 'replay', run: c.replay, description: 'Restart the current song' },
  {
    name: 'remove', aliases: ['rm'], run: c.remove,
    description: 'Remove a song from the queue',
    options: b => b.addIntegerOption(o => o.setName('position').setDescription('Position in the queue').setRequired(true).setMinValue(1).setAutocomplete(true)),
    toArgs: i => defined(int(i, 'position')),
  },
  {
    name: 'move', aliases: ['mv'], run: c.move,
    description: 'Move a song in the queue',
    options: b => b
      .addIntegerOption(o => o.setName('from').setDescription('Current position').setRequired(true).setMinValue(1).setAutocomplete(true))
      .addIntegerOption(o => o.setName('to').setDescription('New position').setRequired(true).setMinValue(1).setAutocomplete(true)),
    toArgs: i => defined(int(i, 'from'), int(i, 'to')),
  },
  { name: 'clear', run: c.clear, description: 'Empty the queue (keeps the current song)' },
  {
    name: 'lyrics', run: c.lyrics,
    description: 'Lyrics of the current song (or another)',
    options: b => b.addStringOption(o => o.setName('song').setDescription('Artist - song (empty = current song)').setMaxLength(200)),
    toArgs: i => defined(str(i, 'song')),
  },
  {
    name: 'filter', run: c.filter,
    description: 'Audio filters: bassboost, nightcore, vaporwave, 8D...',
    options: b => b.addStringOption(o => o.setName('name').setDescription('Filter (or off)').addChoices(
      ...Object.entries(FILTERS).map(([id, f]) => ({ name: `${f.emoji} ${f.label}`, value: id })),
      { name: '❌ Off', value: 'off' },
    )),
    toArgs: i => defined(str(i, 'name')),
  },
  {
    name: 'autoplay', run: c.autoplay,
    description: 'Keep playing similar songs when the queue ends',
    options: b => b.addBooleanOption(o => o.setName('enabled').setDescription('On or off')),
    toArgs: i => {
      const v = i.options.getBoolean('enabled');
      return v === null ? [] : [v ? 'on' : 'off'];
    },
  },
  { name: 'restore', run: c.restoreQueue, description: 'Bring back the queue from before a restart' },
  {
    name: 'playlist', aliases: ['pl'], run: c.playlist,
    description: 'Your own playlists',
    options: b => {
      const name = o => o.setName('name').setDescription('Playlist name').setRequired(true).setMaxLength(32).setAutocomplete(true);
      return b
        .addSubcommand(sc => sc.setName('list').setDescription('Your playlists'))
        .addSubcommand(sc => sc.setName('show').setDescription('Songs in a playlist').addStringOption(name))
        .addSubcommand(sc => sc.setName('save').setDescription('Save the current song + queue').addStringOption(name))
        .addSubcommand(sc => sc.setName('add').setDescription('Add the current song').addStringOption(name))
        .addSubcommand(sc => sc.setName('load').setDescription('Play a playlist').addStringOption(name)
          .addBooleanOption(o => o.setName('shuffle').setDescription('Shuffle it')))
        .addSubcommand(sc => sc.setName('remove').setDescription('Remove a song').addStringOption(name)
          .addIntegerOption(o => o.setName('position').setDescription('Song number').setRequired(true).setMinValue(1)))
        .addSubcommand(sc => sc.setName('delete').setDescription('Delete a playlist').addStringOption(name));
    },
    toArgs: i => {
      const sub = i.options.getSubcommand();
      const name = i.options.getString('name') ?? '';
      const extra = sub === 'load' && i.options.getBoolean('shuffle') ? ['shuffle']
        : sub === 'remove' ? [String(i.options.getInteger('position'))] : [];
      return [sub, ...name.split(/\s+/).filter(Boolean), ...extra];
    },
  },
  {
    name: 'meetup', aliases: ['quedada', 'event'], run: social.quedada,
    description: 'Plan a game session: everyone answers going / late / can\'t',
    options: b => b
      .addStringOption(o => o.setName('when').setDescription('21:00, 9pm, 2h, tomorrow 20:30').setRequired(true).setMaxLength(30))
      .addStringOption(o => o.setName('game').setDescription('What are we playing?').setMaxLength(100)),
    toArgs: i => [...str(i, 'when').split(/\s+/), ...(str(i, 'game') ?? '').split(/\s+/).filter(Boolean)],
  },
  {
    name: 'remind', aliases: ['reminder', 'recuerdame'], run: social.remind,
    description: 'Remind you of something later',
    options: b => b
      .addSubcommand(sc => sc.setName('me').setDescription('New reminder')
        .addStringOption(o => o.setName('when').setDescription('2h, 30m, 21:30, tomorrow 9:00').setRequired(true).setMaxLength(30))
        .addStringOption(o => o.setName('what').setDescription('What to remind you').setRequired(true).setMaxLength(500)))
      .addSubcommand(sc => sc.setName('list').setDescription('Your reminders'))
      .addSubcommand(sc => sc.setName('delete').setDescription('Delete a reminder')
        .addIntegerOption(o => o.setName('number').setDescription('From /remind list').setRequired(true).setMinValue(1))),
    toArgs: i => {
      const sub = i.options.getSubcommand();
      if (sub === 'list') return ['list'];
      if (sub === 'delete') return ['delete', String(i.options.getInteger('number'))];
      return [...str(i, 'when').split(/\s+/), ...str(i, 'what').split(/\s+/)];
    },
  },
  {
    name: 'birthday', aliases: ['bday', 'cumple'], run: social.birthday,
    description: 'Birthdays: Ayame congratulates you on the day',
    options: b => b
      .addSubcommand(sc => sc.setName('list').setDescription('Upcoming birthdays'))
      .addSubcommand(sc => sc.setName('set').setDescription('Save your birthday')
        .addStringOption(o => o.setName('date').setDescription('Day/month, like 25/12').setRequired(true).setMaxLength(10)))
      .addSubcommand(sc => sc.setName('remove').setDescription('Forget your birthday'))
      .addSubcommand(sc => sc.setName('channel').setDescription('Channel for the wishes (admins)')
        .addChannelOption(o => o.setName('channel').setDescription('Text channel').setRequired(true)
          .addChannelTypes(ChannelType.GuildText))),
    toArgs: i => {
      const sub = i.options.getSubcommand();
      if (sub === 'set') return ['set', str(i, 'date')];
      if (sub === 'channel') return ['channel', i.options.getChannel('channel').id];
      return [sub];
    },
  },
  {
    name: 'poll', aliases: ['encuesta'], run: social.poll,
    description: 'Quick poll with Discord\'s voting',
    options: b => b
      .addStringOption(o => o.setName('question').setDescription('The question').setRequired(true).setMaxLength(300))
      .addStringOption(o => o.setName('options').setDescription('Options separated by | (2 to 10)').setRequired(true).setMaxLength(600))
      .addIntegerOption(o => o.setName('hours').setDescription('How long it stays open (default 24)').setMinValue(1).setMaxValue(768)),
    toArgs: i => [str(i, 'question'), '|', str(i, 'options'), ...(int(i, 'hours') ? [`${int(i, 'hours')}h`] : [])],
  },
  {
    name: 'trivia', aliases: ['guess', 'adivina'], run: fun.trivia,
    description: 'Guess the song: a clip plays, first to type the title wins',
    options: b => b
      .addIntegerOption(o => o.setName('rounds').setDescription('3 to 20 (default 5)').setMinValue(3).setMaxValue(20))
      .addStringOption(o => o.setName('topic').setDescription('Genre, artist or decade (empty = your most played)').setMaxLength(100))
      .addBooleanOption(o => o.setName('stop').setDescription('End the current game')),
    toArgs: i => i.options.getBoolean('stop') ? ['stop']
      : [...defined(int(i, 'rounds')), ...(str(i, 'topic') ?? '').split(/\s+/).filter(Boolean)],
  },
  {
    name: 'wrapped', run: fun.wrapped,
    description: 'Your server\'s music Wrapped: top songs, DJs and hours',
    options: b => b.addStringOption(o => o.setName('period').setDescription('Default: this year').addChoices(
      { name: 'This month', value: 'month' }, { name: 'This year', value: 'year' }, { name: 'All time', value: 'all' },
    )),
    toArgs: i => defined(str(i, 'period')),
  },
  {
    name: 'tts', aliases: ['say', 'di'], run: fun.tts,
    description: 'Ayame reads your text aloud in voice (for people without a mic)',
    options: b => b
      .addSubcommand(sc => sc.setName('say').setDescription('Read a text aloud')
        .addStringOption(o => o.setName('text').setDescription('What to say').setRequired(true).setMaxLength(300)))
      .addSubcommand(sc => sc.setName('channel').setDescription('Read everything written in a channel (admins)')
        .addChannelOption(o => o.setName('channel').setDescription('Text channel (empty = turn off)').addChannelTypes(ChannelType.GuildText)))
      .addSubcommand(sc => sc.setName('stop').setDescription('Stop reading')),
    toArgs: i => {
      const sub = i.options.getSubcommand();
      if (sub === 'channel') return ['channel', i.options.getChannel('channel')?.id ?? 'off'];
      if (sub === 'stop') return ['stop'];
      return str(i, 'text').split(/\s+/);
    },
  },
  { name: 'help', run: c.help, description: 'Everything Ayame can do' },
  { name: 'freegames', run: handleFreeGames, description: 'Free games on Epic and more' },
  { name: 'deals', run: handleDeals, description: 'Top 10 game deals right now' },
  {
    name: 'alerts', run: c.alerts,
    description: 'Auto-post free Epic games and good deals (admins)',
    admin: true,
    options: b => b
      .addSubcommand(sc => sc.setName('status').setDescription('Current alert settings'))
      .addSubcommand(sc => sc.setName('channel').setDescription('Channel for the alerts')
        .addChannelOption(o => o.setName('channel').setDescription('Text channel').setRequired(true)
          .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)))
      .addSubcommand(sc => sc.setName('off').setDescription('Turn all alerts off'))
      .addSubcommand(sc => sc.setName('freegames').setDescription('Free Epic games on or off')
        .addBooleanOption(o => o.setName('enabled').setDescription('On or off').setRequired(true)))
      .addSubcommand(sc => sc.setName('deals').setDescription('Good deals on or off')
        .addBooleanOption(o => o.setName('enabled').setDescription('On or off').setRequired(true)))
      .addSubcommand(sc => sc.setName('discount').setDescription('Minimum discount for deals')
        .addIntegerOption(o => o.setName('percent').setDescription('50 to 95').setRequired(true).setMinValue(50).setMaxValue(95)))
      .addSubcommand(sc => sc.setName('now').setDescription('Check the stores right now')),
    toArgs: i => {
      const sub = i.options.getSubcommand();
      if (sub === 'channel') return [sub, i.options.getChannel('channel').id];
      if (sub === 'freegames' || sub === 'deals') return [sub, i.options.getBoolean('enabled') ? 'on' : 'off'];
      if (sub === 'discount') return [sub, String(i.options.getInteger('percent'))];
      return [sub];
    },
  },
  {
    name: 'prefix', run: c.prefixCmd,
    description: 'Show or change the command prefix (admins)',
    admin: true,
    options: b => b.addStringOption(o => o.setName('new').setDescription('1 to 5 characters').setMaxLength(5)),
    toArgs: i => defined(str(i, 'new')),
  },
  {
    name: 'dj', run: c.dj,
    description: 'Set or remove the DJ role (admins)',
    admin: true,
    options: b => b
      .addRoleOption(o => o.setName('role').setDescription('DJ role'))
      .addBooleanOption(o => o.setName('off').setDescription('Remove the DJ role')),
    toArgs: i => i.options.getBoolean('off') ? ['off'] : defined(i.options.getRole('role')?.id),
  },
  {
    name: 'musicchannel', run: c.musicchannel,
    description: 'Only use music in one channel (admins/DJ)',
    options: b => b
      .addChannelOption(o => o.setName('channel').setDescription('Text channel for music')
        .addChannelTypes(ChannelType.GuildText))
      .addBooleanOption(o => o.setName('off').setDescription('Allow music in any channel again')),
    toArgs: i => i.options.getBoolean('off') ? ['off'] : defined(i.options.getChannel('channel')?.id),
  },
  {
    name: 'voteskip', run: c.voteskip,
    description: 'Turn vote skip on or off',
    options: b => b.addBooleanOption(o => o.setName('enabled').setDescription('On or off')),
    toArgs: i => {
      const v = i.options.getBoolean('enabled');
      return v === null ? [] : [v ? 'on' : 'off'];
    },
  },
];

// Comandos de música: si el servidor tiene canal de música, solo van ahí.
const MUSIC_COMMANDS = new Set([
  'play', 'skip', 'forceskip', 'stop', 'pause', 'resume', 'queue', 'np', 'loop', 'back',
  'search', 'sleep', 'grab', '247', 'sponsorblock', 'shuffle', 'volume', 'seek', 'replay',
  'remove', 'move', 'clear', 'lyrics', 'filter', 'autoplay', 'restore', 'playlist',
]);
for (const d of COMMAND_DEFS) {
  if (MUSIC_COMMANDS.has(d.name)) d.run = c.musicOnly(d.run);
}

/** Mapa nombre/alias → handler para los comandos con prefijo. */
const PREFIX_COMMANDS = Object.assign(Object.create(null), Object.fromEntries(
  COMMAND_DEFS.flatMap(d => [d.name, ...(d.aliases ?? [])].map(n => [n, d.run])),
)); // sin prototipo: "!constructor" no debe encontrar nada

const BY_NAME = new Map(COMMAND_DEFS.map(d => [d.name, d]));

/** Definiciones JSON para registrar en Discord. */
function slashCommandData() {
  return COMMAND_DEFS.map(d => {
    const b = new SlashCommandBuilder()
      .setName(d.name)
      .setDescription(d.description)
      .setContexts(InteractionContextType.Guild);
    if (d.admin) b.setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild);
    d.options?.(b);
    return b.toJSON();
  });
}

module.exports = { COMMAND_DEFS, PREFIX_COMMANDS, BY_NAME, MUSIC_COMMANDS, slashCommandData };
