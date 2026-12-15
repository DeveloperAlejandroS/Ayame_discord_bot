'use strict';

// Filtros de audio. Se aplican en ffmpeg al reabrir la canción en el punto
// donde iba (igual que un seek), así que tardan unos segundos en oírse.
// `speed` es cuánto más rápido avanza la canción (nightcore/vaporwave).

const FILTERS = Object.freeze({
  bassboost: { label: 'Bass Boost',  emoji: '🔊', af: 'bass=g=10:f=110:w=0.6', speed: 1 },
  nightcore: { label: 'Nightcore',   emoji: '🌙', af: 'aresample=48000,asetrate=60000,aresample=48000', speed: 1.25 },
  vaporwave: { label: 'Vaporwave',   emoji: '🌴', af: 'aresample=48000,asetrate=38400,aresample=48000', speed: 0.8 },
  '8d':      { label: '8D',          emoji: '🎧', af: 'apulsator=hz=0.08', speed: 1 },
  karaoke:   { label: 'Karaoke',     emoji: '🎤', af: 'pan=stereo|c0=c0-c1|c1=c1-c0', speed: 1 },
  treble:    { label: 'Treble',      emoji: '✨', af: 'treble=g=6', speed: 1 },
  soft:      { label: 'Soft',        emoji: '☁️', af: 'lowpass=f=3500,volume=1.1', speed: 1 },
});

function getFilter(name) {
  return name && Object.hasOwn(FILTERS, name) ? FILTERS[name] : null;
}

module.exports = { FILTERS, getFilter };
