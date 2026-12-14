'use strict';

// Utilidades de tiempo para !seek y la barra de progreso.

/** "1:02:03" | "1:30" | "90" → segundos, o null si no es válido. */
function parseClock(text) {
  const s = String(text ?? '').trim();
  if (!/^\d+(:\d{1,2}){0,2}$/.test(s)) return null;
  const parts = s.split(':').map(Number);
  if (parts.slice(1).some(p => p >= 60)) return null;
  return parts.reduce((acc, p) => acc * 60 + p, 0);
}

/**
 * Interpreta el argumento de !seek.
 * "1:30" o "90" → posición absoluta; "+10" / "-1:00" → relativa a la actual.
 * @returns {{ seconds: number, relative: boolean } | null}
 */
function parseSeek(text) {
  const s = String(text ?? '').trim();
  const m = /^([+-])?(.+)$/.exec(s);
  if (!m) return null;
  const value = parseClock(m[2]);
  if (value === null) return null;
  if (!m[1]) return { seconds: value, relative: false };
  return { seconds: m[1] === '-' ? -value : value, relative: true };
}

/** Segundos → "m:ss" o "h:mm:ss". */
function formatClock(totalSeconds) {
  const t = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = t % 60;
  const ss = String(s).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

module.exports = { parseClock, parseSeek, formatClock };
