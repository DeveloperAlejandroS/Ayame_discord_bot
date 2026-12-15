'use strict';

// Versión de ffmpeg para GET /health. Se calcula una sola vez: cambiar ffmpeg
// exige reiniciar el bot de todas formas.

const { spawn } = require('child_process');

/**
 * Saca la versión de la primera línea de `ffmpeg -version`.
 * "ffmpeg version 7.1 Copyright..." → "7.1"; "n7.1.1-..." → "7.1.1";
 * compilaciones de desarrollo ("N-1234-g...") se devuelven tal cual.
 */
function parseFfmpegVersion(out) {
  const first = String(out ?? '').split(/\r?\n/)[0];
  const m = /^ffmpeg version (\S+)/i.exec(first.trim());
  if (!m) return null;
  const num = /^n?(\d+(?:\.\d+)+)/.exec(m[1]);
  return num ? num[1] : m[1];
}

let cached = null;

/** Versión de ffmpeg o null si no está instalado. */
function getFfmpegVersion(bin = 'ffmpeg') {
  cached ??= new Promise(resolve => {
    let out = '';
    let proc;
    try {
      proc = spawn(bin, ['-version'], { windowsHide: true });
    } catch {
      return resolve(null);
    }
    const timer = setTimeout(() => { try { proc.kill(); } catch {} }, 10_000);
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', d => { out += d; });
    proc.on('error', () => { clearTimeout(timer); resolve(null); });
    proc.on('close', code => { clearTimeout(timer); resolve(code === 0 ? parseFfmpegVersion(out) : null); });
  });
  return cached;
}

module.exports = { parseFfmpegVersion, getFfmpegVersion };
