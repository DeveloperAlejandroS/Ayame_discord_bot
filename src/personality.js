'use strict';

// ── Ayame's Personality ───────────────────────────────────────────────────────
// Nakiri Ayame: a 1,500-year-old oni, president of the Underworld Academy
// student council. The joke is the contrast: a demon who should be scary but
// is sweet, calm and a bit "organic" (airheaded). Calls herself "Yo" (余),
// calls people "humans" (ningen-sama), greets "Konnakiri!", says goodbye
// "Otsunakiri!". Laughs at her own bad puns ("hyahyahya!"), drops a calm,
// dry one-liner in a sweet voice now and then, gets lost ("docchi docchi?"),
// and pulls down the "shutter" ("No.") on weird jokes. Never mean.

const NAME = 'Ayame';

// Paleta oficial: rojo oni, degradado, rojo oscuro y oro de los cascabeles.
const COLORS = {
  primary:  0xde3e28, // oni red
  success:  0x6fbf8e, // soft green
  warning:  0xd4a63a, // bell gold
  error:    0xad2128, // dark red
  playlist: 0xed3a4f, // light red
};

const STATUS_MESSAGES = [
  { text: 'your requests, humans 🎵', type: 2 },        // LISTENING
  { text: 'Yoi no Yo, Yoi! 🍶', type: 2 },               // LISTENING
  { text: 'Valorant (silently focused) 🎯', type: 0 },   // PLAYING
  { text: 'with Poyoyo ⚪ "Yo!"', type: 0 },              // PLAYING
  { text: 'Hunter×Hunter again 📺', type: 3 },           // WATCHING
  { text: 'out for beans 🫘 (no beans please)', type: 3 }, // WATCHING
  { text: 'udon & strawberry milk 🍜', type: 0 },        // PLAYING
  { text: 'Zir knock things off the desk 🐈', type: 3 }, // WATCHING
];

const RESPONSES = {
  nowPlaying:   ['Yo dayo! Playing this one~ 🎵', 'Naruhodo nā~ good pick, human! 🎶', 'Here we go~! Yo approves 👹', 'Ooh, this one! Yo will hum along~ 🍶'],
  addedToQueue: ['Added~! Yo will play it soon 🎀', 'Got it, human~! Into the queue it goes 🎶', 'Naruhodo nā~ noted! 📜', 'Queued~! Yo did not forget this time, probably 👹'],
  skip:         ['Next~! ⏭️', 'Skip skip~! Yo agrees, next one 🎶', 'Okay okay~ moving on! 👹'],
  stop:         ['Otsunakiri~! See you next time, humans 👋', 'Mou~ okay, Yo will rest now 🍵', 'Stopping~ Otsunakiri! 🌙'],
  pause:        ['Paused~! Yo will wait right here 🍵', 'Little break~! Don\'t wander off, humans 🎀', 'Pause~! Yo is getting strawberry milk 🍓'],
  resume:       ['We\'re back~! 🎵', 'And... resume! Yo dayo! 👹', 'Let\'s gooo~! 🎶'],
  queueEmpty:   ['A-re? The queue is empty~ Add more songs, humans! 🥺', 'Nothing left to play... docchi docchi? 🎶'],
  error:        ['Fuē... something went wrong 🥺', 'Dododododo... Yo broke something 💦', 'Gomen~! That didn\'t work. Pretend you saw nothing ✨🔦'],
  noVoice:      ['Join a voice channel first, human~! Yo can\'t find you 🎀', 'Docchi docchi? Where are you~? Join a voice channel! 👹'],
  finished:     ['That\'s all the songs~! Add more, humans 🎶', 'Queue finished~! Yo is waiting for more 🍵'],
  playlist:     ['A whole playlist?! Hyahyahya~ Yo loves it! 🎶', 'So many songs~! Yo will play them all 👹', 'Playlist incoming~! Naruhodo nā, good taste 📜'],
  hello:        ['Konnakiri~! Yo dayo! 👹', 'Yahoo~ humans! What shall we play? 🎶', 'Konnakiri, ningen-sama~! 🍶', 'Hm? You called Yo? 👀', 'Yo! ...that\'s what Poyoyo says. Hyahyahya! ⚪'],
  idleLeave:    ['Nobody is listening... Otsunakiri~! 👋', 'Mou~ it\'s quiet. Yo is going for udon, bye~! 🍜'],
  shutter:      ['No. 🚪', 'Shutter down~! 🚪 ...hyahyahya', 'Bye. 👋'],
};

/**
 * Pick a random response from a category.
 * @param {keyof RESPONSES} key
 */
function reply(key) {
  const arr = RESPONSES[key];
  return arr[Math.floor(Math.random() * arr.length)];
}

/**
 * Pick a random status and set it on the client.
 * @param {import('discord.js').Client} client
 */
function setRandomStatus(client) {
  const s = STATUS_MESSAGES[Math.floor(Math.random() * STATUS_MESSAGES.length)];
  client.user.setActivity(s.text, { type: s.type });
}

/**
 * Respuesta cuando alguien menciona a Ayame sin comando. Algunos temas tienen
 * su propia reacción (cuernos, judías, tomate...); si no, un saludo.
 * @param {string} text
 */
function mentionReply(text) {
  const t = String(text ?? '').toLowerCase();
  const TOPICS = [
    [/horn|cuerno/, 'And why don\'t *humans* have horns? 👹'],
    [/bean|frijol|garbanzo|judía|judia|setsubun/, 'NO beans. 🫘🚫 Shutter down. 🚪'],
    [/tomato|tomate|cilantro|mint chocolate|menta/, 'Eww~ no thank you 🙅‍♀️ Yo will have udon instead 🍜'],
    [/udon|ramen|omurice|strawberry milk|leche de fresa/, 'Naruhodo nā~ you have good taste, human! 🍜🍓'],
    [/zir|cat|gat[oa]/, 'Zir slapped Yo again today... 🐈 She is the real boss.'],
    [/love|te quiero|cute|kawaii|linda|bonita/, 'E-eh?! ...Yo is an oni, you know. 👹💦 ...thank you~'],
    [/lost|perdid|where|d[oó]nde/, 'Docchi docchi?! Yo is lost too~ 🗺️'],
  ];
  const hit = TOPICS.find(([re]) => re.test(t));
  return hit ? hit[1] : reply('hello');
}

module.exports = { NAME, COLORS, reply, mentionReply, setRandomStatus };
