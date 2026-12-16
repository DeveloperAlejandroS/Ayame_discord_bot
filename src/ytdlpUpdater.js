'use strict';

// Actualización automática de yt-dlp. YouTube cambia a menudo y un yt-dlp viejo
// es la causa número uno de "no suena nada". Al arrancar, y luego cada N horas,
// se ejecuta `yt-dlp -U`. Si yt-dlp se instaló con pip/pipx o un gestor de
// paquetes, -U no puede actualizarse solo: se avisa en el log y se sigue.

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { YTDLP, YTDLP_BASE_ARGS, killYtdlp } = require('./ytdlp');
const { config } = require('./config');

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
  if (/Updated yt-dlp to|Updated to /i.test(text)) return { status: 'updated', message: lastLine(text) };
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

// ── Copia de seguridad y vuelta atrás ────────────────────────────────────────
// Antes de actualizar se guarda el ejecutable actual. Después se prueba el nuevo
// con un vídeo conocido: si falla y el viejo sí funciona, se vuelve al viejo.

const TEST_VIDEO = 'https://www.youtube.com/watch?v=jNQXAC9IVRw'; // "Me at the zoo", el primer vídeo de YouTube

/** Ruta real del ejecutable (busca en el PATH si hace falta), o null. */
function resolveBinary(bin = YTDLP) {
  if (path.isAbsolute(bin) || bin.includes('/') || bin.includes('\\')) return fs.existsSync(bin) ? path.resolve(bin) : null;
  const exts = process.platform === 'win32' ? ['', '.exe'] : [''];
  for (const dir of String(process.env.PATH ?? '').split(path.delimiter).filter(Boolean)) {
    for (const ext of exts) {
      const f = path.join(dir, bin.endsWith('.exe') ? bin : bin + ext);
      if (fs.existsSync(f) && fs.statSync(f).isFile()) return f;
    }
  }
  return null;
}

function backupPath(file) {
  const ext = path.extname(file); // "yt-dlp.exe" → "yt-dlp.prev.exe" (Windows ejecuta por extensión)
  return ext ? file.slice(0, -ext.length) + '.prev' + ext : file + '.prev';
}

/** ¿Este yt-dlp saca el audio de un vídeo de YouTube? */
async function smokeTest(bin, url = TEST_VIDEO) {
  const { code } = await run([...YTDLP_BASE_ARGS, '--simulate', '--no-warnings', '--no-playlist', '-f', 'bestaudio', '--', url], 60_000, bin);
  return code === 0;
}

// ── Versión "carpeta" (yt-dlp_win.zip) ───────────────────────────────────────
// En Windows, el yt-dlp.exe de un solo archivo tarda ~1,7 s en arrancar en cada
// llamada (se descomprime entero); la versión carpeta (yt-dlp.exe + _internal)
// arranca en ~0,4 s. Pero `yt-dlp -U` no sabe actualizarla: cambia el .exe por el
// de un solo archivo. Así que esa versión se actualiza aquí: se baja el zip
// oficial, se comprueba su SHA-256 y se cambia la carpeta entera.

const RELEASE_REPOS = {
  stable: 'yt-dlp/yt-dlp',
  nightly: 'yt-dlp/yt-dlp-nightly-builds',
  master: 'yt-dlp/yt-dlp-master-builds',
};
const FOLDER_ZIP = 'yt-dlp_win.zip';

/** ¿Es la versión carpeta (hay un _internal junto al .exe)? */
function isFolderBuild(real) {
  return !!real && process.platform === 'win32' && fs.existsSync(path.join(path.dirname(real), '_internal'));
}

/** Busca el hash de un archivo en un SHA2-256SUMS ("<hash>  <archivo>"). */
function sumFor(sums, name) {
  for (const line of String(sums ?? '').split(/\r?\n/)) {
    const m = /^([0-9a-f]{64})\s+\*?(.+)$/i.exec(line.trim());
    if (m && m[2].trim() === name) return m[1].toLowerCase();
  }
  return null;
}

async function fetchOk(url, as = 'text') {
  const res = await fetch(url, { headers: { 'User-Agent': 'ayame-bot' }, signal: AbortSignal.timeout(120_000) });
  if (!res.ok) throw new Error(`${url} → HTTP ${res.status}`);
  return as === 'json' ? res.json() : as === 'buffer' ? Buffer.from(await res.arrayBuffer()) : res.text();
}

function expandZip(zip, dest) {
  return new Promise((resolve, reject) => {
    const ps = spawn('powershell', ['-NoProfile', '-NonInteractive', '-Command',
      `Expand-Archive -LiteralPath '${zip.replace(/'/g, "''")}' -DestinationPath '${dest.replace(/'/g, "''")}' -Force`],
    { windowsHide: true, stdio: 'ignore' });
    ps.on('error', reject);
    ps.on('close', code => (code === 0 ? resolve() : reject(new Error(`Expand-Archive salió con ${code}`))));
  });
}

async function updateFolderBuild(real, channel, test) {
  const dir = path.dirname(real);
  const exe = path.basename(real);
  const repo = RELEASE_REPOS[channel] ?? RELEASE_REPOS.nightly;
  const current = await getVersion(real);
  const { tag_name: tag } = await fetchOk(`https://api.github.com/repos/${repo}/releases/latest`, 'json');
  if (!tag) throw new Error('GitHub no dio la última versión');
  if (current && current === tag) return { status: 'current', message: `yt-dlp ${current} (${channel}) está al día` };

  const base = `https://github.com/${repo}/releases/download/${tag}`;
  const [zip, sums] = await Promise.all([fetchOk(`${base}/${FOLDER_ZIP}`, 'buffer'), fetchOk(`${base}/SHA2-256SUMS`)]);
  const want = sumFor(sums, FOLDER_ZIP);
  const got = require('crypto').createHash('sha256').update(zip).digest('hex');
  if (!want || want !== got) throw new Error('el SHA-256 del zip no coincide; no lo instalo');

  const work = fs.mkdtempSync(path.join(require('os').tmpdir(), 'ayame-ytdlp-'));
  const fresh = dir + '.new';
  const prev = dir + '.prev';
  try {
    fs.writeFileSync(path.join(work, FOLDER_ZIP), zip);
    fs.rmSync(fresh, { recursive: true, force: true });
    await expandZip(path.join(work, FOLDER_ZIP), fresh);
    if (!(await getVersion(path.join(fresh, exe)))) throw new Error('la versión nueva no arranca');
    fs.rmSync(prev, { recursive: true, force: true });
    try {
      fs.renameSync(dir, prev);
    } catch (err) {
      // Windows no deja mover la carpeta si hay un yt-dlp en marcha: se reintenta luego.
      throw new Error(`yt-dlp está en uso, lo actualizo más tarde (${err.code ?? err.message})`);
    }
    fs.renameSync(fresh, dir);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
    fs.rmSync(fresh, { recursive: true, force: true });
  }

  const result = { status: 'updated', message: `yt-dlp ${current ?? '?'} → ${tag} (${channel}, versión carpeta)` };
  if (test && !(await smokeTest(real)) && (await smokeTest(path.join(prev, exe)))) {
    try {
      fs.renameSync(dir, dir + '.broken-' + Date.now());
      fs.renameSync(prev, dir);
      result.status = 'rolledback';
      result.message = 'la versión nueva no podía reproducir YouTube; vuelvo a la anterior';
      console.warn(`[yt-dlp] ⚠️ ${result.message}`);
    } catch (err) {
      console.warn('[yt-dlp] No pude volver a la versión anterior:', err.message);
    }
  }
  return result;
}

function updateYtdlp(bin, { channel = config.ytdlp.channel, test = true } = {}) {
  updating ??= (async () => {
    console.log(`[yt-dlp] Buscando actualización (${channel})...`);
    const real = resolveBinary(bin ?? YTDLP);
    if (isFolderBuild(real)) {
      let result;
      try {
        result = await updateFolderBuild(real, channel, test);
      } catch (err) {
        result = { status: 'error', message: err.message };
      }
      const log = result.status === 'error' ? console.warn : console.log;
      log(`[yt-dlp] ${result.status === 'updated' ? 'Actualizado' : result.status === 'current' ? 'Al día' : 'Sin actualizar'}: ${result.message}`);
      return result;
    }
    const backup = real ? backupPath(real) : null;
    if (real) {
      try { fs.copyFileSync(real, backup); } catch (err) { console.debug('[yt-dlp] Sin copia de seguridad:', err.message); }
    }
    const { code, out } = await run(['--update-to', channel], 120_000, bin);
    const result = parseUpdateOutput(code, out);
    const log = result.status === 'error' || result.status === 'unsupported' ? console.warn : console.log;
    log(`[yt-dlp] ${result.status === 'updated' ? 'Actualizado' : result.status === 'current' ? 'Al día' : 'Sin actualizar'}: ${result.message}`);

    if (result.status === 'updated' && test && real && backup && fs.existsSync(backup)) {
      if (!(await smokeTest(bin))) {
        if (await smokeTest(backup)) {
          try {
            // En Windows un .exe en uso no se puede sobrescribir, pero sí renombrar.
            const broken = real + '.broken';
            try { fs.rmSync(broken, { force: true }); } catch {}
            fs.renameSync(real, broken);
            fs.copyFileSync(backup, real);
            result.status = 'rolledback';
            result.message = 'la versión nueva no podía reproducir YouTube; vuelvo a la anterior';
            console.warn(`[yt-dlp] ⚠️ ${result.message}`);
          } catch (err) {
            console.warn('[yt-dlp] No pude volver a la versión anterior:', err.message);
          }
        } else {
          console.warn('[yt-dlp] La versión nueva tampoco puede con YouTube, pero la anterior tampoco: me quedo con la nueva.');
        }
      }
    }
    return result;
  })().finally(() => { updating = null; });
  return updating;
}

// ── Arreglo al primer fallo ──────────────────────────────────────────────────

const REPAIR_COOLDOWN_MS = 30 * 60 * 1000;
let lastRepairAt = 0;

/**
 * YouTube bloqueó una canción: actualiza yt-dlp ya (como mucho cada 30 min).
 * @returns {Promise<boolean>} true si se instaló una versión nueva
 */
async function repair(now = Date.now()) {
  if (!config.ytdlp.autoUpdate) return false;
  if (now - lastRepairAt < REPAIR_COOLDOWN_MS && !updating) return false;
  lastRepairAt = now;
  const r = await updateYtdlp();
  return r.status === 'updated';
}

/**
 * Programa la actualización al arrancar y cada `everyHours`.
 * Si hay música sonando (`isBusy()`), espera para no cortar nada.
 */
function startAutoUpdate({ everyHours = 24, isBusy = () => false, onDone = () => {} } = {}) {
  let timer = null;
  const schedule = ms => { timer = setTimeout(tick, ms); timer.unref?.(); };
  async function tick() {
    if (isBusy()) return schedule(RETRY_WHEN_BUSY_MS);
    try { await updateYtdlp(); await onDone(); } catch (err) { console.warn('[yt-dlp] Error al actualizar:', err.message); }
    schedule(everyHours * 3600 * 1000);
  }
  schedule(5_000); // deja arrancar el bot primero
  return () => clearTimeout(timer);
}

module.exports = { getVersion, updateYtdlp, isUpdating, startAutoUpdate, parseUpdateOutput, repair, resolveBinary, backupPath, smokeTest, isFolderBuild, sumFor };
