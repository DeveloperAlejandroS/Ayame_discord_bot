'use strict';

// Tarjetas "full custom": el bot dibuja el mensaje como una imagen PNG con el
// mismo estilo que el launcher (gris claro, tinta casi negra, rojo oni, letras
// condensadas grandes, etiquetas en monoespaciada y el arte de Ayame a un lado).
//
// Si algo falla (librería, fuentes, imágenes), quien llama usa los embeds de
// siempre: las tarjetas nunca deben dejar al bot sin mensaje.

const fs = require('fs');
const path = require('path');

let canvasLib = null;
try {
  canvasLib = require('@napi-rs/canvas');
} catch {
  canvasLib = null; // sin la librería: las tarjetas quedan desactivadas
}

const C = {
  bg:    '#E4E4E6',
  card:  '#F2F2F4',
  track: '#D0D0D4',
  wm:    '#D3D3D7',
  ink:   '#18181D',
  ink2:  '#3F3F48',
  muted: '#6B6B76',
  acc:   '#DE3E28',
  accD:  '#AD2128',
  ok:    '#1F9D61',
};

// Fuentes del launcher; en Linux/Docker caen a las genéricas.
const F = {
  display: '"Bahnschrift", "Arial Narrow", "DejaVu Sans Condensed", sans-serif',
  body:    '"Segoe UI", "Noto Sans", "DejaVu Sans", sans-serif',
  mono:    '"Consolas", "Cascadia Mono", "DejaVu Sans Mono", monospace',
  jp:      '"Yu Gothic UI", "Yu Gothic", "Noto Sans CJK JP", "Meiryo", sans-serif',
};
const CONDENSE = 0.8; // Bahnschrift no trae la variante condensada en canvas: se estrecha a mano

// ── Imágenes (portadas y arte) ────────────────────────────────────────────────

const IMG_TIMEOUT_MS = 4000;
const imgCache = new Map(); // src → Promise<Image|null>
const IMG_CACHE_MAX = 80;

function loadImageCached(src) {
  if (!canvasLib || !src) return Promise.resolve(null);
  if (imgCache.has(src)) return imgCache.get(src);
  const p = (async () => {
    try {
      let data;
      if (/^https?:\/\//i.test(src)) {
        const res = await fetch(src, { signal: AbortSignal.timeout(IMG_TIMEOUT_MS) });
        if (!res.ok) return null;
        data = Buffer.from(await res.arrayBuffer());
      } else {
        data = await fs.promises.readFile(src);
      }
      return await canvasLib.loadImage(data);
    } catch {
      return null;
    }
  })();
  imgCache.set(src, p);
  while (imgCache.size > IMG_CACHE_MAX) imgCache.delete(imgCache.keys().next().value);
  // un fallo no se recuerda: la próxima vez se reintenta
  p.then(img => { if (!img) imgCache.delete(src); });
  return p;
}

/** La primera imagen que cargue de una lista de candidatas (o de una sola). */
async function loadFirst(srcs) {
  for (const src of [].concat(srcs ?? [])) {
    const img = await loadImageCached(src);
    if (img) return img;
  }
  return null;
}

/** Arte de Ayame de la carpeta de arte: `<nombre>.png|jpg` o, si no, cualquiera. */
function pickArt(artDir, names) {
  if (!artDir) return null;
  let files;
  try { files = fs.readdirSync(artDir); } catch { return null; }
  const imgs = files.filter(f => /\.(png|jpe?g|webp)$/i.test(f));
  for (const n of names) {
    const hit = imgs.find(f => f.toLowerCase().startsWith(n));
    if (hit) return path.join(artDir, hit);
  }
  return imgs.length ? path.join(artDir, imgs[0]) : null;
}

// ── Dibujo ────────────────────────────────────────────────────────────────────

function setFont(ctx, weight, size, family) {
  ctx.font = `${weight} ${size}px ${family}`;
}

/** Texto condensado (escala horizontal). Devuelve el ancho dibujado. */
function condensed(ctx, text, x, y, size, { color = C.ink, weight = 700, align = 'left', squeeze = CONDENSE } = {}) {
  setFont(ctx, weight, size, F.display);
  const w = ctx.measureText(text).width * squeeze;
  const startX = align === 'right' ? x - w : align === 'center' ? x - w / 2 : x;
  ctx.save();
  ctx.translate(startX, y);
  ctx.scale(squeeze, 1);
  ctx.fillStyle = color;
  ctx.textBaseline = 'alphabetic';
  ctx.fillText(text, 0, 0);
  ctx.restore();
  return w;
}

function condensedWidth(ctx, text, size, weight = 700, squeeze = CONDENSE) {
  setFont(ctx, weight, size, F.display);
  return ctx.measureText(text).width * squeeze;
}

/** Parte `text` en líneas que caben en `maxW` (como mucho `maxLines`, con …). */
function wrapCondensed(ctx, text, size, maxW, maxLines, weight = 700) {
  // se mide en mayúsculas porque se dibuja en mayúsculas
  const words = String(text ?? '').toUpperCase().split(/\s+/).filter(Boolean);
  const lines = [];
  let cur = '';
  for (const w of words) {
    const next = cur ? `${cur} ${w}` : w;
    if (condensedWidth(ctx, next, size, weight) <= maxW) { cur = next; continue; }
    if (cur) lines.push(cur);
    cur = w;
    if (lines.length === maxLines) break;
  }
  if (lines.length < maxLines && cur) lines.push(cur);
  if (lines.length > maxLines) lines.length = maxLines;
  const used = lines.join(' ').split(/\s+/).length;
  if (used < words.length || condensedWidth(ctx, lines[lines.length - 1] ?? '', size, weight) > maxW) {
    let last = lines[lines.length - 1] ?? '';
    while (last && condensedWidth(ctx, `${last}…`, size, weight) > maxW) last = last.slice(0, -1);
    lines[lines.length - 1] = `${last.trimEnd()}…`;
  }
  return lines;
}

function ellipsize(ctx, text, maxW) {
  let t = String(text ?? '');
  if (ctx.measureText(t).width <= maxW) return t;
  while (t && ctx.measureText(`${t}…`).width > maxW) t = t.slice(0, -1);
  return `${t.trimEnd()}…`;
}

function mono(ctx, text, x, y, size, color = C.muted, { weight = 400, align = 'left', spacing = 0 } = {}) {
  setFont(ctx, weight, size, F.mono);
  ctx.fillStyle = color;
  ctx.textAlign = align;
  ctx.textBaseline = 'alphabetic';
  if ('letterSpacing' in ctx) ctx.letterSpacing = `${spacing}px`;
  ctx.fillText(text, x, y);
  if ('letterSpacing' in ctx) ctx.letterSpacing = '0px';
  ctx.textAlign = 'left';
}

/** Imagen recortada para llenar el rectángulo (object-fit: cover). */
function drawCover(ctx, img, x, y, w, h, { focusX = 0.5, focusY = 0.5 } = {}) {
  const s = Math.max(w / img.width, h / img.height);
  const sw = w / s;
  const sh = h / s;
  const sx = Math.max(0, Math.min(img.width - sw, (img.width - sw) * focusX));
  const sy = Math.max(0, Math.min(img.height - sh, (img.height - sh) * focusY));
  ctx.drawImage(img, sx, sy, sw, sh, x, y, w, h);
}

/** Arte de Ayame a la derecha, fundido hacia el fondo por la izquierda. */
function drawArt(ctx, art, x, y, w, h, focusY = 0.25) {
  if (!art) return;
  ctx.save();
  ctx.beginPath();
  ctx.rect(x, y, w, h);
  ctx.clip();
  drawCover(ctx, art, x, y, w, h, { focusX: 0.5, focusY });
  const g = ctx.createLinearGradient(x, 0, x + w * 0.55, 0);
  g.addColorStop(0, C.bg);
  g.addColorStop(1, 'rgba(228,228,230,0)');
  ctx.fillStyle = g;
  ctx.fillRect(x, y, w * 0.55 + 1, h);
  ctx.restore();
}

/** Marca de agua vertical en japonés (百鬼). */
function watermark(ctx, text, x, y, size) {
  setFont(ctx, 900, size, F.jp);
  ctx.fillStyle = C.wm;
  ctx.textBaseline = 'top';
  let cy = y;
  for (const ch of text) {
    ctx.fillText(ch, x, cy);
    cy += size * 0.95;
  }
  ctx.textBaseline = 'alphabetic';
}

/** Placeholder con estilo cuando una portada no carga. */
function coverPlaceholder(ctx, x, y, w, h, label) {
  ctx.save();
  ctx.beginPath(); ctx.rect(x, y, w, h); ctx.clip();
  ctx.fillStyle = C.ink;
  ctx.fillRect(x, y, w, h);
  ctx.fillStyle = C.acc;
  ctx.fillRect(x, y + h - 6, w, 6);
  const size = Math.min(28, h * 0.3);
  const [line] = wrapCondensed(ctx, label, size, w - 24, 1);
  condensed(ctx, line ?? '', x + 12, y + h - 18, size, { color: '#F2F3F5' });
  ctx.restore();
}

// Las tarjetas no tienen transparencia: en JPEG (calidad 95) se ven igual,
// pesan ~3 veces menos que en PNG y se codifican ~9 veces más rápido
// (7 ms en vez de 62 ms en "Now playing"), lo que importa porque el
// reproductor se vuelve a dibujar y subir cada pocos segundos.
const CARD_FORMAT = 'jpeg';
const CARD_QUALITY = 95;
const CARD_EXT = 'jpg';
function encodeCard(canvas) {
  return canvas.encode(CARD_FORMAT, CARD_QUALITY);
}

function clock(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${r}` : `${m}:${r}`;
}

// ── Tarjeta "Now playing" ─────────────────────────────────────────────────────

/**
 * @param {object} o
 * @param {string} o.title
 * @param {string} [o.requester]
 * @param {string} [o.thumbnail]
 * @param {number} [o.positionSec]
 * @param {number} [o.durationSec]  0 = desconocida (directo)
 * @param {boolean} [o.paused]
 * @param {'off'|'track'|'queue'} [o.loop]
 * @param {number} [o.volume]
 * @param {string|null} [o.filter]
 * @param {boolean} [o.autoplay]
 * @param {string[]} [o.upNext]   títulos siguientes (los 2 primeros se dibujan)
 * @param {number} [o.queueCount]
 * @param {string|null} [o.artDir]
 * @returns {Promise<Buffer>}
 */
async function nowPlayingCard(o) {
  if (!canvasLib) throw new Error('@napi-rs/canvas no está instalado');
  const W = 1200, H = 530;
  const canvas = canvasLib.createCanvas(W, H);
  const ctx = canvas.getContext('2d');

  const [cover, art] = await Promise.all([
    loadFirst(o.thumbnail),
    loadImageCached(pickArt(o.artDir, ['nowplaying', 'player', 'songs', 'home'])),
  ]);

  ctx.fillStyle = C.bg;
  ctx.fillRect(0, 0, W, H);
  drawArt(ctx, art, W - 430, 0, 430, H, 0.2);
  watermark(ctx, '百鬼', 22, 26, 150);

  // franja superior y etiqueta
  ctx.fillStyle = C.acc;
  ctx.fillRect(0, 0, W, 8);
  const label = o.paused ? '—01 / PAUSED' : '—01 / NOW PLAYING';
  mono(ctx, label, 60, 64, 20, C.acc, { weight: 700, spacing: 3 });

  // portada con bloque rojo desplazado
  const cx = 60, cy = 96, cw = 400, ch = 225;
  ctx.fillStyle = C.acc;
  ctx.fillRect(cx + 12, cy + 12, cw, ch);
  if (cover) {
    ctx.save();
    ctx.beginPath(); ctx.rect(cx, cy, cw, ch); ctx.clip();
    drawCover(ctx, cover, cx, cy, cw, ch);
    ctx.restore();
  } else {
    coverPlaceholder(ctx, cx, cy, cw, ch, o.title);
  }
  if (o.paused) {
    ctx.fillStyle = 'rgba(24,24,29,0.55)';
    ctx.fillRect(cx, cy, cw, ch);
    ctx.fillStyle = '#F2F3F5';
    ctx.fillRect(cx + cw / 2 - 26, cy + ch / 2 - 34, 18, 68);
    ctx.fillRect(cx + cw / 2 + 8, cy + ch / 2 - 34, 18, 68);
  }

  // título y datos
  const tx = 500, tMax = (art ? W - 430 + 150 : W - 60) - tx;
  const lines = wrapCondensed(ctx, o.title, 58, tMax, 2);
  let ty = 150;
  for (const line of lines) { condensed(ctx, line, tx, ty, 58); ty += 56; }
  setFont(ctx, 400, 22, F.body);
  ctx.fillStyle = C.ink2;
  ctx.fillText(ellipsize(ctx, `Requested by ${o.requester ?? 'someone'}`, tMax), tx, ty + 4);

  // chips de estado
  const chips = [
    `VOL ${o.volume ?? 100}%`,
    o.loop === 'track' ? 'LOOP SONG' : o.loop === 'queue' ? 'LOOP QUEUE' : 'LOOP OFF',
  ];
  if (o.filter) chips.push(String(o.filter).toUpperCase());
  if (o.autoplay) chips.push('AUTOPLAY');
  let chipX = tx;
  const chipY = ty + 30;
  setFont(ctx, 700, 15, F.mono);
  for (const c of chips) {
    const w = ctx.measureText(c).width + 22;
    ctx.fillStyle = C.card;
    ctx.fillRect(chipX, chipY, w, 30);
    ctx.fillStyle = C.ink;
    ctx.fillText(c, chipX + 11, chipY + 20);
    chipX += w + 8;
  }

  // barra de progreso
  const px = 60, py = 372, pw = W - 120 - (art ? 250 : 0);
  const total = Number(o.durationSec) || 0;
  const pos = Math.min(total || Infinity, Number(o.positionSec) || 0);
  ctx.fillStyle = C.track;
  ctx.fillRect(px, py, pw, 10);
  if (total) {
    const fw = Math.max(10, Math.round(pw * (pos / total)));
    ctx.fillStyle = C.acc;
    ctx.fillRect(px, py, fw, 10);
    ctx.fillStyle = C.ink;
    ctx.fillRect(px + fw - 4, py - 7, 8, 24);
    mono(ctx, clock(pos), px, py + 42, 20, C.ink, { weight: 700 });
    mono(ctx, clock(total), px + pw, py + 42, 20, C.muted, { align: 'right' });
  } else {
    ctx.fillStyle = C.acc;
    ctx.fillRect(px, py, pw, 10);
    mono(ctx, `LIVE · ${clock(pos)}`, px, py + 42, 20, C.acc, { weight: 700 });
  }

  // a continuación (debajo de los tiempos)
  const next = (o.upNext ?? []).slice(0, 2);
  const ny = py + 80;
  mono(ctx, '—02 / UP NEXT', px, ny, 16, C.acc, { weight: 700, spacing: 2 });
  setFont(ctx, 400, 18, F.body);
  ctx.fillStyle = C.ink2;
  const more = (o.queueCount ?? 0) - next.length;
  const moreText = more > 0 ? `+${more} MORE` : '';
  const nMax = pw - 175 - (moreText ? 120 : 0);
  const nextText = next.length
    ? next.map((t, i) => `${i + 1}. ${t}`).join('    ')
    : 'Nothing yet — add more songs!';
  ctx.fillText(ellipsize(ctx, nextText, nMax), px + 175, ny);
  if (moreText) mono(ctx, moreText, px + pw, ny, 15, C.muted, { align: 'right', spacing: 1 });

  // pie
  ctx.fillStyle = C.ink;
  ctx.fillRect(0, H - 40, W, 40);
  mono(ctx, 'AYAME · 百鬼あやめ', 60, H - 14, 15, '#F2F3F5', { weight: 700, spacing: 2 });
  mono(ctx, o.paused ? 'PRESS ▶ TO RESUME' : 'YO IS PLAYING THIS FOR YOU, HUMANS~', W - 60, H - 14, 15, '#9CA3AF', { align: 'right', spacing: 1 });

  return encodeCard(canvas);
}

// ── Tarjeta "Added to queue" (pequeña) ───────────────────────────────────────

/**
 * @param {object} o
 * @param {string} o.title
 * @param {string} [o.thumbnail]
 * @param {number} o.position   posición en la cola (1 = la siguiente)
 * @param {string} [o.duration] p. ej. "3:15"
 * @param {string} [o.requester]
 * @returns {Promise<Buffer>}
 */
async function addedCard(o) {
  if (!canvasLib) throw new Error('@napi-rs/canvas no está instalado');
  const W = 1200, H = 220;
  const canvas = canvasLib.createCanvas(W, H);
  const ctx = canvas.getContext('2d');
  const cover = await loadFirst(o.thumbnail);

  ctx.fillStyle = C.bg;
  ctx.fillRect(0, 0, W, H);
  ctx.fillStyle = C.acc;
  ctx.fillRect(0, 0, 10, H);

  // portada
  const cx = 48, cy = 30, cw = 284, ch = 160;
  ctx.fillStyle = C.acc;
  ctx.fillRect(cx + 9, cy + 9, cw, ch);
  if (cover) {
    ctx.save();
    ctx.beginPath(); ctx.rect(cx, cy, cw, ch); ctx.clip();
    drawCover(ctx, cover, cx, cy, cw, ch);
    ctx.restore();
  } else {
    coverPlaceholder(ctx, cx, cy, cw, ch, o.title);
  }

  // número grande de posición a la derecha
  const pos = `#${o.position ?? '?'}`;
  const posW = condensedWidth(ctx, pos, 150);
  condensed(ctx, pos, W - 48, 168, 150, { color: C.wm, align: 'right' });

  const tx = 372, tMax = W - 48 - posW - 30 - tx;
  mono(ctx, '+ ADDED TO QUEUE', tx, 62, 18, C.acc, { weight: 700, spacing: 3 });
  const lines = wrapCondensed(ctx, o.title, 46, tMax, 2);
  let ty = 112;
  for (const line of lines) { condensed(ctx, line, tx, ty, 46); ty += 44; }
  const meta = [o.duration, o.requester ? `by ${o.requester}` : null, o.position === 1 ? 'up next' : `position ${o.position}`]
    .filter(Boolean).join('  ·  ').toUpperCase();
  setFont(ctx, 400, 18, F.mono);
  ctx.fillStyle = C.muted;
  ctx.fillText(ellipsize(ctx, meta, tMax), tx, H - 30);

  return encodeCard(canvas);
}

// ── Tarjeta de ofertas / juegos gratis ────────────────────────────────────────

/**
 * @param {object} o
 * @param {string} o.heading       p. ej. "GOOD DEALS"
 * @param {string} o.label         p. ej. "−75% OR MORE"
 * @param {Array<{title: string, store?: string, price?: string, was?: string,
 *                discount?: number|null, note?: string, image?: string|string[]}>} o.items
 * @param {string} [o.footer]
 * @param {string|null} [o.artDir]
 * @returns {Promise<Buffer>}
 */
async function listCard(o) {
  if (!canvasLib) throw new Error('@napi-rs/canvas no está instalado');
  const items = (o.items ?? []).slice(0, 10);
  const W = 1200, HEAD = 210, ROW = 124, FOOT = 56;
  const H = HEAD + items.length * ROW + FOOT;
  const canvas = canvasLib.createCanvas(W, H);
  const ctx = canvas.getContext('2d');

  const [art, ...covers] = await Promise.all([
    loadImageCached(pickArt(o.artDir, ['deals', 'games', 'home', 'logs'])),
    ...items.map(it => loadFirst(it.image)),
  ]);

  ctx.fillStyle = C.bg;
  ctx.fillRect(0, 0, W, H);

  // cabecera
  drawArt(ctx, art, W - 460, 0, 460, HEAD, 0.3);
  watermark(ctx, '百鬼', W - 520, 20, 84);
  ctx.fillStyle = C.acc;
  ctx.fillRect(0, 0, W, 8);
  mono(ctx, `—03 / ${o.label ?? ''}`.toUpperCase(), 60, 66, 20, C.acc, { weight: 700, spacing: 3 });
  condensed(ctx, String(o.heading ?? '').toUpperCase(), 56, 160, 104);
  ctx.fillStyle = C.ink;
  ctx.fillRect(60, HEAD - 14, W - 120, 3);

  // filas
  items.forEach((it, i) => {
    const y = HEAD + i * ROW;
    if (i % 2 === 1) {
      ctx.fillStyle = C.card;
      ctx.fillRect(40, y + 4, W - 80, ROW - 8);
    }
    mono(ctx, String(i + 1).padStart(2, '0'), 60, y + 72, 26, C.acc, { weight: 700 });

    const cx = 112, cy = y + 16, cw = 196, ch = 92;
    const cover = covers[i];
    if (cover) {
      ctx.save();
      ctx.beginPath(); ctx.rect(cx, cy, cw, ch); ctx.clip();
      drawCover(ctx, cover, cx, cy, cw, ch);
      ctx.restore();
    } else {
      coverPlaceholder(ctx, cx, cy, cw, ch, it.title);
    }

    const tx = cx + cw + 24;
    const priceW = 300;
    const tMax = W - 60 - priceW - tx - 10;
    const [line] = wrapCondensed(ctx, it.title, 42, tMax, 1);
    condensed(ctx, line ?? '', tx, y + 58, 42);
    setFont(ctx, 400, 18, F.mono);
    ctx.fillStyle = C.muted;
    ctx.fillText(ellipsize(ctx, [it.store, it.note].filter(Boolean).join(' · ').toUpperCase(), tMax), tx, y + 92);

    // precio a la derecha
    const rx = W - 60;
    const isFree = it.price && /free/i.test(it.price);
    if (it.discount != null && !isFree) {
      const tag = `−${Math.round(it.discount)}%`;
      setFont(ctx, 700, 22, F.mono);
      const tw = ctx.measureText(tag).width + 24;
      ctx.fillStyle = C.acc;
      ctx.fillRect(rx - priceW + 10, y + 30, tw, 38);
      ctx.fillStyle = '#FFFFFF';
      ctx.fillText(tag, rx - priceW + 22, y + 57);
    }
    if (isFree) condensed(ctx, 'FREE', rx, y + 66, 52, { align: 'right', color: C.ok });
    else if (it.price) condensed(ctx, it.price, rx, y + 66, 52, { align: 'right' });
    if (it.was) {
      setFont(ctx, 400, 18, F.mono);
      const ww = ctx.measureText(it.was).width;
      ctx.fillStyle = C.muted;
      ctx.textAlign = 'right';
      ctx.fillText(it.was, rx, y + 96);
      ctx.textAlign = 'left';
      ctx.fillRect(rx - ww, y + 90, ww, 2);
    }
  });

  // pie
  ctx.fillStyle = C.ink;
  ctx.fillRect(0, H - 40, W, 40);
  mono(ctx, 'AYAME · 百鬼あやめ', 60, H - 14, 15, '#F2F3F5', { weight: 700, spacing: 2 });
  if (o.footer) mono(ctx, o.footer.toUpperCase(), W - 60, H - 14, 15, '#9CA3AF', { align: 'right', spacing: 1 });

  return encodeCard(canvas);
}

module.exports = {
  available: () => !!canvasLib,
  EXT: CARD_EXT,
  nowPlayingCard,
  addedCard,
  listCard,
  clock,
  pickArt,
};
