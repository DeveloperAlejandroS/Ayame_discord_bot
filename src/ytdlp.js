'use strict';

// Localiza el ejecutable de yt-dlp una sola vez para todo el bot.
// Orden: variable YTDLP_PATH → ./yt-dlp en la carpeta del bot → `yt-dlp` del PATH.

const fs   = require('fs');
const path = require('path');
const { spawn } = require('child_process');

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

// En Windows, yt-dlp escribe con la página de códigos del sistema cuando su
// salida va a una tubería, y los títulos con japonés, emojis, etc. se pierden.
const YTDLP_BASE_ARGS = ['--encoding', 'utf-8', ...cookieArgs()];

/**
 * Cookies de YouTube para cuando marca la IP y pide "confirmar que no eres un
 * bot". Orden: YTDLP_COOKIES (ruta a un cookies.txt en formato Netscape) →
 * cookies.txt en la carpeta del bot → YTDLP_COOKIES_FROM_BROWSER (p. ej.
 * firefox; Chrome/Edge en Windows cifran las cookies y yt-dlp no las lee).
 * @param {NodeJS.ProcessEnv} env
 * @returns {string[]}
 */
function cookieArgs(env = process.env, exists = fs.existsSync) {
  const file = env.YTDLP_COOKIES?.trim();
  if (file) {
    if (exists(file)) {
      console.log('[yt-dlp] Cookies:', file);
      return ['--cookies', file];
    }
    console.error(`[yt-dlp] ⚠️ YTDLP_COOKIES apunta a ${file}, que no existe; sigo sin cookies.`);
  }
  const local = [path.join(process.cwd(), 'cookies.txt'), path.join(__dirname, '..', 'cookies.txt')].find(p => exists(p));
  if (local) {
    console.log('[yt-dlp] Cookies:', local);
    return ['--cookies', local];
  }
  const browser = env.YTDLP_COOKIES_FROM_BROWSER?.trim();
  if (browser) {
    console.log('[yt-dlp] Cookies del navegador:', browser);
    return ['--cookies-from-browser', browser];
  }
  return [];
}

/**
 * Mata un proceso de yt-dlp. En Windows yt-dlp.exe es un lanzador que abre otro
 * proceso: matar solo el primero deja el segundo vivo, así que se usa taskkill.
 */
function killYtdlp(proc) {
  if (proc.exitCode !== null || proc.signalCode !== null || !proc.pid) return;
  if (process.platform !== 'win32') { proc.kill('SIGKILL'); return; }
  const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
  spawn(taskkill, ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
    .on('error', () => proc.kill('SIGKILL'));
}

module.exports = { YTDLP, YTDLP_BASE_ARGS, killYtdlp, cookieArgs };
