'use strict';

// ── Ayame's Personality ───────────────────────────────────────────────────────
// Cute kawaii anime girl vibes 🌸

const NAME = 'Ayame';

const COLORS = {
  primary:  0xffb7c5, // sakura pink
  success:  0xb5ead7, // mint green
  warning:  0xffdac1, // peach
  error:    0xff9aa2, // soft red
  playlist: 0xc7ceea, // lavender
};

const STATUS_MESSAGES = [
  { text: 'your favorite songs 🎵', type: 2 },   // LISTENING
  { text: 'with my hair ribbons 🎀', type: 0 },  // PLAYING
  { text: 'anime openings 🌸', type: 2 },         // LISTENING
  { text: 'you senpai~ 👀', type: 3 },            // WATCHING
  { text: 'lo-fi & chill 🍵', type: 2 },          // LISTENING
  { text: 'kawaii music 💕', type: 2 },            // LISTENING
];

const RESPONSES = {
  nowPlaying:   ['Kyaa~ playing this one! 🎵', 'Hai~! Here we go! 🌸', 'Mou~ this song is so good! 💕', 'Uwaa~ I love this one! ✨'],
  addedToQueue: ['Added to the queue, ne~! 🎀', 'Okay okay~! I got it! 💖', 'Hai! I\'ll play it soon, I promise! 🌸', 'Yatta~! Added! ✨'],
  skip:         ['Skipping~! Next one! ⏭️💕', 'Hai hai~! Skipping! 🌸', 'Okay~ next song coming right up! 🎵'],
  stop:         ['Mou~... okay I\'ll stop... 🥺', 'Bye bye~! See you next time! 🌸', 'Aww~ okay, stopping now... 💔'],
  pause:        ['Pausing~! Don\'t go too far! 🎀', 'Okay~ taking a little break! 🌸', 'Paused~! I\'ll be right here waiting! 💕'],
  resume:       ['Yatta~! We\'re back! 🎵', 'Hai~! Resuming now! 💖', 'Let\'s go~! 🌸'],
  queueEmpty:   ['Mou~... the queue is empty... 🥺 Add more songs ne~!', 'A-re~? Nothing left to play... 🌸 Add more!'],
  error:        ['Kyaa~! Something went wrong! 🥺', 'Mou~! I couldn\'t do that... 💦', 'Gomen nasai~! I failed! 🥺'],
  noVoice:      ['Mou~! You need to be in a voice channel first! 🎀', 'Kyaa~! Join a voice channel and I\'ll come to you! 🌸'],
  finished:     ['Mou~... all done! The queue is empty~ 🥺🌸', 'Aww~ that\'s all the songs! Add more ne~! 💕'],
  playlist:     ['Uwaa~! A whole playlist?! So many songs~! 🌸💕', 'Kyaa~! Loading all these songs for you~! 🎀', 'Hai hai~! Playlist coming right up~! ✨'],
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

module.exports = { NAME, COLORS, reply, setRandomStatus };
