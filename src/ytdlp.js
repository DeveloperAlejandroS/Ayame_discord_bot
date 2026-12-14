'use strict';

// Localiza el ejecutable de yt-dlp una sola vez para todo el bot.
// Orden: variable YTDLP_PATH → ./yt-dlp en la carpeta del bot → `yt-dlp` del PATH.

const fs   = require('fs');
const path = require('path');

const binaryName = process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp';

function isWindowsExe(file) {
  // Los ejecutables PE de Windows empiezan por "MZ"; en Linux no se pueden ejecutar.
  if (process.platform === 'win32') return false;
  try {
    const fd  = fs.openSync(file, 'r');
    const buf = Buffer.alloc(2);
    fs.readSync(fd, buf, 0, 2, 0);
    fs.closeSync(fd);
    return buf.toString('latin1') === 'MZ';
  } catch {
    return false;
  }
}

function findYtdlp() {
  if (process.env.YTDLP_PATH) return process.env.YTDLP_PATH;

  const local = [
    path.join(process.cwd(), binaryName),
    path.join(__dirname, '..', binaryName),
  ].find(p => fs.existsSync(p));

  if (local) {
    if (isWindowsExe(local)) {
      console.error(`[yt-dlp] ⚠️ ${local} es un ejecutable de Windows; uso el yt-dlp del sistema.`);
    } else {
      return local;
    }
  }
  return binaryName; // se resuelve en el PATH
}

const YTDLP = findYtdlp();
console.log('[yt-dlp] Usando:', YTDLP);

module.exports = { YTDLP };
