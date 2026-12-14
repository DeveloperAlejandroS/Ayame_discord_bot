'use strict';

// Logs con niveles y copia a archivo.
//
// La salida por consola NO cambia de formato: el launcher lee líneas que
// empiezan por "[AYAME:...]" en stdout, así que ahí no se añade nada. En el
// archivo (logs/ayame-AAAA-MM-DD.log) cada línea lleva hora y nivel.
//
// install() intercepta console.* para que todo el código existente pase por
// aquí sin tocar cada llamada: console.debug → debug, console.log/info → info,
// console.warn → warn, console.error → error.

const fs   = require('fs');
const path = require('path');
const util = require('util');
const { EventEmitter } = require('events');

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

class Logger extends EventEmitter {
  /**
   * @param {{ level?: string, dir?: string, toFile?: boolean, keepDays?: number,
   *           now?: () => Date, write?: { out: Function, err: Function } }} opts
   */
  constructor(opts = {}) {
    super();
    this.level    = LEVELS[opts.level] ? opts.level : 'info';
    this.dir      = opts.dir ?? path.join(process.cwd(), 'logs');
    this.toFile   = opts.toFile ?? true;
    this.keepDays = opts.keepDays ?? 7;
    this.now      = opts.now ?? (() => new Date());
    this.write    = opts.write ?? {
      out: s => process.stdout.write(s),
      err: s => process.stderr.write(s),
    };
    this._day     = null;
    this._stream  = null;
    this._fileFailed = false;
  }

  enabled(level) { return LEVELS[level] >= LEVELS[this.level]; }

  debug(...a) { this._log('debug', a); }
  info(...a)  { this._log('info',  a); }
  warn(...a)  { this._log('warn',  a); }
  error(...a) { this._log('error', a); }

  _log(level, args) {
    if (!this.enabled(level)) return;
    const text = util.format(...args);
    const toErr = level === 'warn' || level === 'error';
    (toErr ? this.write.err : this.write.out)(text + '\n');
    this._toFile(level, text);
    this.emit('line', { time: this.now().toISOString(), level, text });
  }

  _toFile(level, text) {
    if (!this.toFile || this._fileFailed) return;
    try {
      const now = this.now();
      const day = localDay(now);
      if (day !== this._day) this._rotate(day);
      const stamp = localStamp(now);
      const lines = text.split(/\r?\n/).map(l => `${stamp} ${level.toUpperCase().padEnd(5)} ${l}`);
      this._stream.write(lines.join('\n') + '\n');
    } catch (err) {
      // Si no se puede escribir el archivo, el bot sigue funcionando sin él.
      this._fileFailed = true;
      this.write.err(`[Logger] No se pudo escribir en ${this.dir}: ${err.message}\n`);
    }
  }

  _rotate(day) {
    this._stream?.end();
    fs.mkdirSync(this.dir, { recursive: true });
    this._day = day;
    this._stream = fs.createWriteStream(path.join(this.dir, `ayame-${day}.log`), { flags: 'a' });
    this._stream.on('error', err => {
      this._fileFailed = true;
      this.write.err(`[Logger] ${err.message}\n`);
    });
    this.prune();
  }

  /** Borra los archivos de log más antiguos que keepDays. */
  prune() {
    const limit = localDay(new Date(this.now().getTime() - this.keepDays * 86_400_000));
    let files = [];
    try { files = fs.readdirSync(this.dir); } catch { return; }
    for (const f of files) {
      const m = /^ayame-(\d{4}-\d{2}-\d{2})\.log$/.exec(f);
      if (m && m[1] < limit) {
        try { fs.unlinkSync(path.join(this.dir, f)); } catch {}
      }
    }
  }

  /** Redirige console.* a este logger. */
  install() {
    console.debug = (...a) => this.debug(...a);
    console.log   = (...a) => this.info(...a);
    console.info  = (...a) => this.info(...a);
    console.warn  = (...a) => this.warn(...a);
    console.error = (...a) => this.error(...a);
    return this;
  }

  close() {
    return new Promise(resolve => {
      if (!this._stream) return resolve();
      this._stream.end(resolve);
      this._stream = null;
      this._day = null;
    });
  }
}

function localDay(d) {
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** Hora local con desfase, p. ej. 2026-12-14T18:13:14.040-05:00 */
function localStamp(d) {
  const p = (n, w = 2) => String(Math.abs(n)).padStart(w, '0');
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  return `${localDay(d)}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}` +
    `${sign}${p(Math.trunc(off / 60))}:${p(off % 60)}`;
}

module.exports = { Logger, LEVELS, localDay, localStamp };
