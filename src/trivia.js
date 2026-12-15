'use strict';

// "Adivina la canción": lógica pura (títulos y respuestas). El juego en sí,
// que pone el audio y lee el chat, está en funCommands.js.

/** Minúsculas, sin tildes ni signos: "¡Despacito!" → "despacito". */
function norm(text) {
  return String(text ?? '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9ñ]+/g, ' ')
    .trim();
}

const NOISE = /\b(official|oficial|video|videoclip|music|musical|lyrics?|letra|audio|hd|hq|4k|remaster(ed)?|live|en vivo|visualizer|mv|clip)\b/gi;

/**
 * Separa un título de YouTube en artista y canción:
 * "Shakira - Hips Don't Lie (Official 4K Video) ft. Wyclef Jean" →
 * { artist: 'Shakira', song: "Hips Don't Lie" }
 */
function splitTitle(title) {
  let t = String(title ?? '')
    .replace(/[([【［].*?[)\]】］]/g, ' ')         // (Official Video), [HD]...
    .replace(/\s(ft\.?|feat\.?|featuring|con)\s.*$/i, ' ') // ft. otros
    .replace(/\|.*$/, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const m = /^(.+?)\s[-–—~:]\s(.+)$/.exec(t);
  let artist = null;
  if (m) { artist = m[1].trim(); t = m[2].trim(); }
  const song = t.replace(NOISE, ' ').replace(/["“”]/g, '').replace(/\s+/g, ' ').trim() || t;
  return { artist, song };
}

/** Distancia de edición (Levenshtein). */
function distance(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}

/** Parecido de 0 a 1. */
function similarity(a, b) {
  const max = Math.max(a.length, b.length);
  return max ? 1 - distance(a, b) / max : 1;
}

/**
 * ¿La respuesta acierta `target`? Vale si lo contiene entero o si se parece
 * mucho (faltas de ortografía). Los objetivos muy cortos tienen que ser exactos.
 */
function matches(guess, target) {
  const g = norm(guess);
  const t = norm(target);
  if (!g || !t) return false;
  if (t.length <= 3) return g === t || g.split(' ').includes(t);
  if (g.includes(t)) return true;
  if (g.length < Math.min(4, t.length)) return false;
  return similarity(g, t) >= 0.75;
}

/**
 * Puntuación de una respuesta: 'song' (2 puntos), 'artist' (1) o null.
 * @param {string} guess
 * @param {{ song: string, artist: string|null }} answer
 */
function judge(guess, answer) {
  if (matches(guess, answer.song)) return 'song';
  if (answer.artist && matches(guess, answer.artist)) return 'artist';
  return null;
}

/** Segundo por el que empezar a sonar: entre el 25 % y el 55 % de la canción. */
function clipStart(durationSec, rand = Math.random) {
  const d = Number(durationSec) || 0;
  if (d < 60) return 0;
  return Math.floor(d * (0.25 + rand() * 0.3));
}

module.exports = { norm, splitTitle, similarity, matches, judge, clipStart };
