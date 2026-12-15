'use strict';

// Actualización automática de yt-dlp. YouTube cambia a menudo y un yt-dlp viejo
// es la causa número uno de "no suena nada". Al arrancar, y luego cada N horas,
// se ejecuta `yt-dlp -U`. Si yt-dlp se instaló con pip/pipx o un gestor de
// paquetes, -U no puede actualizarse solo: se avisa en el log y se sigue.

const { spawn } = require('child_process');
const { YTDLP, killYtdlp } = require('./ytdlp');

const RETRY_WHEN_BUSY_MS = 30 * 60 * 1000;

function run(args, timeoutMs = 120_000, bin = YTDLP) {
  return new Promise(resolve => {
    let out = '';
    let proc;
    try {
      proc = spawn(bin, args, { windowsHide: true });
    } catch (err) {
      return resolve({ code: -1, out: err.message });
    }
    const timer = setTimeout(() => { killYtdlp(proc); }, timeoutMs);
    proc.stdout.setEncoding('utf8');
    proc.stderr.setEncoding('utf8');
    proc.stdout.on('data', d => { out += d; });
    proc.stderr.on('data', d => { out += d; });
    proc.on('error', err => { clearTimeout(timer); resolve({ code: -1, out: err.code === 'ENOENT' ? 'yt-dlp no está instalado' : err.message }); });
    proc.on('close', code => { clearTimeout(timer); resolve({ code: code ?? -1, out: out.trim() }); });
  });
}

/** Versión instalada de yt-dlp, o null si no se puede ejecutar. */
async function getVersion(bin) {
  const { code, out } = await run(['--version'], 15_000, bin);
  return code === 0 ? out.split(/\r?\n/)[0] : null;
}

/**
 * Interpreta la salida de `yt-dlp -U`.
 * @returns {{ status: 'updated'|'current'|'unsupported'|'error', message: string }}
 */
function parseUpdateOutput(code, out) {
  const text = out || '';
  if (/Updated yt-dlp to/i.test(text)) return { status: 'updated', message: lastLine(text) };
  if (/is up to date|already up.to.date/i.test(text)) return { status: 'current', message: lastLine(text) };
  if (/pip|package manager|cannot update|not supported|--update is not available/i.test(text)) {
    return { status: 'unsupported', message: 'yt-dlp se instaló con pip o un gestor de paquetes; actualízalo por ahí (ej. pipx upgrade yt-dlp)' };
  }
  if (code === 0) return { status: 'current', message: lastLine(text) || 'sin cambios' };
  return { status: 'error', message: lastLine(text) || `código ${code}` };
}

function lastLine(text) {
  return text.trim().split(/\r?\n/).filter(Boolean).pop() ?? '';
}

let updating = null; // actualización en marcha (nunca dos `yt-dlp -U` a la vez)

/** true si hay una actualización en marcha. */
function isUpdating() { return updating !== null; }

function updateYtdlp(bin) {
  updating ??= (async () => {
    console.log('[yt-dlp] Buscando actualización...');
    const { code, out } = await run(['-U'], 120_000, bin);
    const result = parseUpdateOutput(code, out);
    const log = result.status === 'error' || result.status === 'unsupported' ? console.warn : console.log;
    log(`[yt-dlp] ${result.status === 'updated' ? 'Actualizado' : result.status === 'current' ? 'Al día' : 'Sin actualizar'}: ${result.message}`);
    return result;
  })().finally(() => { updating = null; });
  return updating;
}

/**
 * Programa la actualización al arrancar y cada `everyHours`.
 * Si hay música sonando (`isBusy()`), espera para no cortar nada.
 */
function startAutoUpdate({ everyHours = 24, isBusy = () => false } = {}) {
  let timer = null;
  const schedule = ms => { timer = setTimeout(tick, ms); timer.unref?.(); };
  async function tick() {
    if (isBusy()) return schedule(RETRY_WHEN_BUSY_MS);
    try { await updateYtdlp(); } catch (err) { console.warn('[yt-dlp] Error al actualizar:', err.message); }
    schedule(everyHours * 3600 * 1000);
  }
  schedule(5_000); // deja arrancar el bot primero
  return () => clearTimeout(timer);
}

module.exports = { getVersion, updateYtdlp, isUpdating, startAutoUpdate, parseUpdateOutput };
