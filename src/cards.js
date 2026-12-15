'use strict';

// Tarjetas "full custom": el bot dibuja el mensaje como una imagen PNG.
// Estilo: interfaz suave tipo app (paneles blancos redondeados sobre un fondo
// rosa-rojo claro, pastillas, títulos gordos con borde) y Ayame recortada
// saliéndose del marco, en los colores oni de Ayame (rojo, blanco, tinta).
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
  bgA:    '#FCEFF0', // fondo, arriba
  bgB:    '#F5D3D7', // fondo, abajo
  frame:  '#F0B9C0', // panel grande
  panel:  '#FFFFFF',
  soft:   '#FDE8EA', // pastillas y cajitas
  line:   '#F3CBD0',
  ink:    '#2A1F24',
  ink2:   '#5B4A51',
  muted:  '#A08790',
  acc:    '#DE3E28', // rojo oni
  acc2:   '#ED3A4F',
  accD:   '#AD2128',
  ok:     '#1F9D61',
};

const F = {
  display: '"Bahnschrift", "Arial Rounded MT Bold", "DejaVu Sans", sans-serif',
  body:    '"Segoe UI", "Noto Sans", "DejaVu Sans", sans-serif',
  jp:      '"Yu Gothic UI", "Yu Gothic", "Noto Sans CJK JP", "Meiryo", sans-serif',
};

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

/**
 * Arte de Ayame: un recorte con fondo transparente, `cutout-<nombre>.png`
 * (el primero de `names` que exista) o, si no, cualquier `cutout-*.png`.
 */
function pickArt(artDir, names) {
  if (!artDir) return null;
  let files;
  try { files = fs.readdirSync(artDir); } catch { return null; }
  const cutouts = files.filter(f => /^cutout-.*\.png$/i.test(f));
  for (const n of names) {
    const hit = cutouts.find(f => f.toLowerCase() === `cutout-${n}.png`);
    if (hit) return path.join(artDir, hit);
  }
  return cutouts.length ? path.join(artDir, cutouts[0]) : null;
}

// ── Dibujo básico ─────────────────────────────────────────────────────────────

function setFont(ctx, weight, size, family = F.body) {
  ctx.font = `${weight} ${size}px ${family}`;
}

function rr(ctx, x, y, w, h, r) {
  const k = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + k, y);
  ctx.arcTo(x + w, y, x + w, y + h, k);
  ctx.arcTo(x + w, y + h, x, y + h, k);
  ctx.arcTo(x, y + h, x, y, k);
  ctx.arcTo(x, y, x + w, y, k);
  ctx.closePath();
}

function fillRR(ctx, x, y, w, h, r, color, shadow = false) {
  ctx.save();
  if (shadow) {
    ctx.shadowColor = 'rgba(173,33,40,0.16)';
    ctx.shadowBlur = 24;
    ctx.shadowOffsetY = 6;
  }
  rr(ctx, x, y, w, h, r);
  ctx.fillStyle = color;
  ctx.fill();
  ctx.restore();
}

/** Imagen recortada para llenar el rectángulo (object-fit: cover), con esquinas redondas. */
function drawCover(ctx, img, x, y, w, h, r = 0, { focusX = 0.5, focusY = 0.5 } = {}) {
  const s = Math.max(w / img.width, h / img.height);
  const sw = w / s;
  const sh = h / s;
  const sx = Math.max(0, Math.min(img.width - sw, (img.width - sw) * focusX));
  const sy = Math.max(0, Math.min(img.height - sh, (img.height - sh) * focusY));
  ctx.save();
  if (r) { rr(ctx, x, y, w, h, r); ctx.clip(); }
  ctx.drawImage(img, sx, sy, sw, sh, x, y, w, h);
  ctx.restore();
}

/** Ayame recortada: alto fijo, pegada abajo, centrada en `cx`. */
function drawCutout(ctx, img, cx, bottom, height) {
  if (!img) return;
  const s = height / img.height;
  const w = img.width * s;
  ctx.save();
  ctx.shadowColor = 'rgba(120,20,30,0.25)';
  ctx.shadowBlur = 18;
  ctx.drawImage(img, cx - w / 2, bottom - height, w, height);
  ctx.restore();
}

function ellipsize(ctx, text, maxW) {
  let t = String(text ?? '');
  if (ctx.measureText(t).width <= maxW) return t;
  while (t && ctx.measureText(`${t}…`).width > maxW) t = t.slice(0, -1);
  return `${t.trimEnd()}…`;
}

/** Parte `text` en líneas que caben en `maxW` con la fuente ya puesta (máx. `maxLines`, con …). */
function wrap(ctx, text, maxW, maxLines) {
  const words = String(text ?? '').split(/\s+/).filter(Boolean);
  const lines = [];
  let cur = '';
  let used = 0;
  for (const w of words) {
    const next = cur ? `${cur} ${w}` : w;
    if (ctx.measureText(next).width <= maxW) { cur = next; used++; continue; }
    if (cur) lines.push(cur);
    if (lines.length === maxLines) { cur = ''; break; }
    cur = w; used++;
  }
  if (cur && lines.length < maxLines) lines.push(cur);
  const last = lines.length - 1;
  if (last >= 0 && (used < words.length || ctx.measureText(lines[last]).width > maxW)) {
    let t = lines[last];
    while (t && ctx.measureText(`${t}…`).width > maxW) t = t.slice(0, -1);
    lines[last] = `${t.trimEnd()}…`;
  }
  return lines;
}

/** Título gordo: relleno de color con borde blanco grueso (estilo pegatina). */
function stickerText(ctx, text, x, y, size, { fill = C.acc, stroke = '#FFFFFF' } = {}) {
  setFont(ctx, 800, size, F.display);
  ctx.lineJoin = 'round';
  ctx.lineWidth = size * 0.18;
  ctx.strokeStyle = C.accD;
  ctx.strokeText(text, x, y + 4);
  ctx.lineWidth = size * 0.13;
  ctx.strokeStyle = stroke;
  ctx.strokeText(text, x, y);
  ctx.fillStyle = fill;
  ctx.fillText(text, x, y);
}

/** Pastilla redondeada con texto. Devuelve su ancho. */
function pill(ctx, text, x, y, { bg = C.soft, color = C.acc, size = 16, weight = 700, padX = 14, h = 32 } = {}) {
  setFont(ctx, weight, size);
  const w = ctx.measureText(text).width + padX * 2;
  fillRR(ctx, x, y, w, h, h / 2, bg);
  ctx.fillStyle = color;
  ctx.textBaseline = 'middle';
  ctx.fillText(text, x + padX, y + h / 2 + 1);
  ctx.textBaseline = 'alphabetic';
  return w;
}

function background(ctx, W, H) {
  const g = ctx.createLinearGradient(0, 0, W * 0.3, H);
  g.addColorStop(0, C.bgA);
  g.addColorStop(1, C.bgB);
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, W, H);
  ctx.fillStyle = 'rgba(222,62,40,0.08)';
  for (const [x, y, r] of [[40, 34, 10], [W - 60, 26, 6], [W * 0.45, 30, 8], [W * 0.7, 18, 5]]) {
    ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill();
  }
}

/** Marca de agua 百鬼 vertical, muy suave. */
function watermark(ctx, text, x, y, size) {
  setFont(ctx, 900, size, F.jp);
  ctx.fillStyle = 'rgba(222,62,40,0.08)';
  ctx.textBaseline = 'top';
  let cy = y;
  for (const ch of text) { ctx.fillText(ch, x, cy); cy += size * 0.95; }
  ctx.textBaseline = 'alphabetic';
}

/** Hueco con estilo cuando una portada no carga. */
function coverPlaceholder(ctx, x, y, w, h, r, label) {
  const g = ctx.createLinearGradient(x, y, x + w, y + h);
  g.addColorStop(0, C.acc2);
  g.addColorStop(1, C.accD);
  ctx.save();
  rr(ctx, x, y, w, h, r);
  ctx.fillStyle = g;
  ctx.fill();
  ctx.clip();
  setFont(ctx, 800, Math.min(26, h * 0.26), F.display);
  ctx.fillStyle = 'rgba(255,255,255,0.92)';
  const [line] = wrap(ctx, String(label ?? '').toUpperCase(), w - 24, 1);
  ctx.fillText(line ?? '', x + 12, y + h - 14);
  ctx.restore();
}

/** Ondas de sonido decorativas. */
function waveform(ctx, x, y, w, h, progress, seed = 7) {
  const bars = Math.floor(w / 9);
  let s = seed;
  const rnd = () => { s = (s * 9301 + 49297) % 233280; return s / 233280; };
  for (let i = 0; i < bars; i++) {
    const bh = Math.max(6, h * (0.25 + 0.75 * Math.abs(Math.sin(i * 0.45)) * (0.5 + rnd() * 0.5)));
    fillRR(ctx, x + i * 9, y + (h - bh) / 2, 5, bh, 2.5, i / bars <= progress ? C.acc : C.line);
  }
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
  const W = 1200, H = 540;
  const canvas = canvasLib.createCanvas(W, H);
  const ctx = canvas.getContext('2d');

  const [cover, art] = await Promise.all([
    loadFirst(o.thumbnail),
    loadImageCached(pickArt(o.artDir, ['nowplaying', 'player'])),
  ]);

  background(ctx, W, H);
  // panel grande (Ayame se sale por arriba)
  const FX = 24, FY = 60, FW = W - 48, FH = H - 84;
  fillRR(ctx, FX, FY, FW, FH, 34, C.frame);
  watermark(ctx, '百鬼', FX + FW - 150, FY + 20, 120);

  // panel blanco principal
  const PX = FX + 22, PY = FY + 22, PW = art ? 790 : FW - 44, PH = FH - 44;
  fillRR(ctx, PX, PY, PW, PH, 26, C.panel, true);

  pill(ctx, o.paused ? '❚❚  PAUSED' : '♪  NOW PLAYING', PX + 26, PY + 22,
    { bg: o.paused ? C.ink2 : C.acc, color: '#FFFFFF', size: 16, h: 34 });
  setFont(ctx, 700, 22);
  ctx.fillStyle = C.acc;
  ctx.textAlign = 'right';
  ctx.fillText('♥', PX + PW - 28, PY + 48);
  ctx.textAlign = 'left';

  // portada
  const cx = PX + 26, cy = PY + 74, cw = 300, ch = 169;
  if (cover) drawCover(ctx, cover, cx, cy, cw, ch, 18);
  else coverPlaceholder(ctx, cx, cy, cw, ch, 18, o.title);
  if (o.paused) {
    ctx.save(); rr(ctx, cx, cy, cw, ch, 18); ctx.fillStyle = 'rgba(42,31,36,0.45)'; ctx.fill(); ctx.restore();
    fillRR(ctx, cx + cw / 2 - 22, cy + ch / 2 - 28, 14, 56, 4, '#FFFFFF');
    fillRR(ctx, cx + cw / 2 + 8, cy + ch / 2 - 28, 14, 56, 4, '#FFFFFF');
  }

  // título y datos
  const tx = cx + cw + 26, tMax = PX + PW - 26 - tx;
  setFont(ctx, 800, 38, F.display);
  const lines = wrap(ctx, o.title, tMax, 2);
  ctx.fillStyle = C.ink;
  let ty = cy + 34;
  for (const line of lines) { ctx.fillText(line, tx, ty); ty += 42; }
  setFont(ctx, 400, 19);
  ctx.fillStyle = C.ink2;
  ctx.fillText(ellipsize(ctx, `Requested by ${o.requester ?? 'someone'}`, tMax), tx, ty + 4);

  const chips = [
    `Vol ${o.volume ?? 100}%`,
    o.loop === 'track' ? 'Loop song' : o.loop === 'queue' ? 'Loop queue' : 'Loop off',
  ];
  if (o.filter) chips.push(String(o.filter));
  if (o.autoplay) chips.push('Autoplay');
  let chipX = tx;
  for (const c of chips) {
    setFont(ctx, 700, 15);
    if (chipX + ctx.measureText(c).width + 24 > PX + PW - 20) break;
    chipX += pill(ctx, c, chipX, ty + 22, { size: 15, h: 30, padX: 12 }) + 8;
  }

  // ondas + barra de progreso
  const total = Number(o.durationSec) || 0;
  const pos = Math.min(total || Infinity, Number(o.positionSec) || 0);
  const prog = total ? pos / total : 1;
  const wx = cx, wy = cy + ch + 22, ww = PW - 52;
  waveform(ctx, wx, wy, ww, 44, prog, (o.title?.length ?? 7) + 3);
  const by = wy + 62;
  const kx = wx + Math.max(10, ww * prog);
  fillRR(ctx, wx, by, ww, 10, 5, C.line);
  fillRR(ctx, wx, by, Math.max(10, ww * prog), 10, 5, C.acc);
  ctx.save();
  ctx.shadowColor = 'rgba(173,33,40,0.35)'; ctx.shadowBlur = 8;
  ctx.beginPath(); ctx.arc(kx, by + 5, 11, 0, Math.PI * 2); ctx.fillStyle = '#FFFFFF'; ctx.fill();
  ctx.restore();
  ctx.beginPath(); ctx.arc(kx, by + 5, 6, 0, Math.PI * 2); ctx.fillStyle = C.acc; ctx.fill();

  setFont(ctx, 700, 17);
  ctx.fillStyle = C.ink2;
  const timeY = by + 38;
  ctx.fillText(total ? clock(pos) : `LIVE · ${clock(pos)}`, wx, timeY);
  if (total) { ctx.textAlign = 'right'; ctx.fillStyle = C.muted; ctx.fillText(clock(total), wx + ww, timeY); ctx.textAlign = 'left'; }

  // a continuación, entre los dos tiempos
  const next = (o.upNext ?? []).slice(0, 2);
  const more = (o.queueCount ?? 0) - next.length;
  const nextText = next.length ? next.map((t, i) => `${i + 1}. ${t}`).join('   ') : 'Nothing yet, add more songs~';
  const nx = wx + 110;
  setFont(ctx, 700, 15);
  ctx.fillStyle = C.acc;
  ctx.fillText('UP NEXT', nx, timeY);
  const upW = ctx.measureText('UP NEXT').width + 12;
  const moreText = more > 0 ? `+${more} more` : '';
  const moreW = moreText ? ctx.measureText(moreText).width + 14 : 0;
  setFont(ctx, 400, 16);
  ctx.fillStyle = C.ink2;
  const nMax = wx + ww - 80 - (nx + upW) - moreW;
  const shown = ellipsize(ctx, nextText, nMax);
  ctx.fillText(shown, nx + upW, timeY);
  if (moreText) {
    const after = nx + upW + ctx.measureText(shown).width + 14;
    setFont(ctx, 700, 14);
    ctx.fillStyle = C.muted;
    ctx.fillText(moreText, after, timeY);
  }

  // Ayame recortada, saliéndose del panel por arriba
  if (art) drawCutout(ctx, art, FX + FW - 170, H - 24, H - 8);

  setFont(ctx, 700, 13);
  ctx.fillStyle = 'rgba(173,33,40,0.6)';
  ctx.fillText('AYAME · 百鬼あやめ', FX + 14, H - 7);

  return canvas.encode('png');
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
  const W = 1200, H = 210;
  const canvas = canvasLib.createCanvas(W, H);
  const ctx = canvas.getContext('2d');
  const cover = await loadFirst(o.thumbnail);

  background(ctx, W, H);
  fillRR(ctx, 20, 18, W - 40, H - 36, 28, C.panel, true);

  const cx = 44, cy = 38, cw = 240, ch = 134;
  if (cover) drawCover(ctx, cover, cx, cy, cw, ch, 16);
  else coverPlaceholder(ctx, cx, cy, cw, ch, 16, o.title);

  // posición en una burbuja a la derecha
  const bx = W - 150;
  fillRR(ctx, bx, 44, 100, 100, 50, C.soft);
  setFont(ctx, 800, 44, F.display);
  ctx.fillStyle = C.acc;
  ctx.textAlign = 'center';
  ctx.fillText(`#${o.position ?? '?'}`, bx + 50, 110);
  ctx.textAlign = 'left';

  const tx = cx + cw + 26, tMax = bx - 24 - tx;
  pill(ctx, '+  ADDED TO QUEUE', tx, 38, { bg: C.acc, color: '#FFFFFF', size: 14, h: 28 });
  setFont(ctx, 800, 32, F.display);
  ctx.fillStyle = C.ink;
  let ty = 102;
  for (const line of wrap(ctx, o.title, tMax, 2)) { ctx.fillText(line, tx, ty); ty += 36; }
  const meta = [o.duration, o.requester ? `by ${o.requester}` : null, o.position === 1 ? 'up next' : `position ${o.position}`]
    .filter(Boolean).join('  ·  ');
  setFont(ctx, 400, 17);
  ctx.fillStyle = C.muted;
  ctx.fillText(ellipsize(ctx, meta, tMax), tx, H - 36);

  return canvas.encode('png');
}

// ── Tarjeta de ofertas / juegos gratis ────────────────────────────────────────

/**
 * @param {object} o
 * @param {string} o.heading       p. ej. "Good deals"
 * @param {string} o.label         p. ej. "−75% or more"
 * @param {Array<{title: string, store?: string, price?: string, was?: string,
 *                discount?: number|null, note?: string, image?: string|string[]}>} o.items
 * @param {string} [o.footer]
 * @param {string|null} [o.artDir]
 * @returns {Promise<Buffer>}
 */
async function listCard(o) {
  if (!canvasLib) throw new Error('@napi-rs/canvas no está instalado');
  const items = (o.items ?? []).slice(0, 10);
  const W = 1200, HEAD = 250, ROW = 118, FOOT = 56;
  const H = HEAD + items.length * ROW + FOOT;
  const canvas = canvasLib.createCanvas(W, H);
  const ctx = canvas.getContext('2d');

  const [art, ...covers] = await Promise.all([
    loadImageCached(pickArt(o.artDir, ['deals', 'games'])),
    ...items.map(it => loadFirst(it.image)),
  ]);

  background(ctx, W, H);
  const FX = 24, FY = 70, FW = W - 48, FH = H - FY - 24;
  fillRR(ctx, FX, FY, FW, FH, 34, C.frame);
  watermark(ctx, '百鬼', FX + FW - 130, FY + 24, 90);

  // cabecera: título pegatina + etiqueta
  const listW = art ? 730 : FW - 44;
  stickerText(ctx, `${String(o.heading ?? '').toUpperCase()}!`, FX + 40, FY + 96, 76);
  pill(ctx, String(o.label ?? ''), FX + 44, FY + 118, { bg: C.panel, color: C.acc, size: 16, h: 32 });

  items.forEach((it, i) => {
    const x = FX + 22, y = HEAD + i * ROW, w = listW, h = ROW - 14;
    fillRR(ctx, x, y, w, h, 22, C.panel, true);

    // número
    fillRR(ctx, x + 16, y + h / 2 - 20, 40, 40, 20, C.soft);
    setFont(ctx, 800, 20, F.display);
    ctx.fillStyle = C.acc;
    ctx.textAlign = 'center';
    ctx.fillText(String(i + 1), x + 36, y + h / 2 + 7);
    ctx.textAlign = 'left';

    const cx = x + 70, cy = y + 12, cw = 170, ch = h - 24;
    if (covers[i]) drawCover(ctx, covers[i], cx, cy, cw, ch, 14);
    else coverPlaceholder(ctx, cx, cy, cw, ch, 14, it.title);

    const priceW = 140;
    const tx = cx + cw + 20;
    const tMax = x + w - priceW - tx;
    setFont(ctx, 800, 27, F.display);
    ctx.fillStyle = C.ink;
    const [line] = wrap(ctx, it.title, tMax, 1);
    ctx.fillText(line ?? '', tx, y + 44);
    setFont(ctx, 400, 16);
    ctx.fillStyle = C.muted;
    ctx.fillText(ellipsize(ctx, [it.store, it.note].filter(Boolean).join('  ·  '), tMax), tx, y + 72);

    // precio
    const rx = x + w - 22;
    const isFree = !!it.price && /free/i.test(it.price);
    const isSoon = !!it.price && /soon/i.test(it.price);
    if (it.discount != null && !isFree && !isSoon) {
      const tag = `−${Math.round(it.discount)}%`;
      setFont(ctx, 700, 15);
      const tw = ctx.measureText(tag).width + 22;
      pill(ctx, tag, rx - tw, y + 12, { bg: C.acc, color: '#FFFFFF', size: 15, h: 26, padX: 11 });
    }
    setFont(ctx, 800, 34, F.display);
    ctx.textAlign = 'right';
    ctx.fillStyle = isFree ? C.ok : isSoon ? C.ink2 : C.ink;
    ctx.fillText(isFree ? 'FREE' : isSoon ? 'SOON' : (it.price ?? ''), rx, y + 72);
    if (it.was) {
      setFont(ctx, 400, 15);
      const ww = ctx.measureText(it.was).width;
      ctx.fillStyle = C.muted;
      ctx.fillText(it.was, rx, y + 94);
      ctx.fillRect(rx - ww, y + 89, ww, 1.5);
    }
    ctx.textAlign = 'left';
  });

  // Ayame recortada a la derecha, saliéndose por arriba
  if (art) {
    // pegada al borde de abajo del panel y sin tapar la lista
    const artH = Math.min(H - 40, 600, ((FX + FW - (FX + 22 + listW) - 10) / art.width) * art.height);
    drawCutout(ctx, art, (FX + 22 + listW + FX + FW) / 2 + 6, FY + FH, artH);
  }

  setFont(ctx, 700, 13);
  ctx.fillStyle = 'rgba(173,33,40,0.6)';
  ctx.fillText('AYAME · 百鬼あやめ', FX + 14, H - 7);
  if (o.footer) { ctx.textAlign = 'right'; ctx.fillText(o.footer, W - FX - 14, H - 7); ctx.textAlign = 'left'; }

  return canvas.encode('png');
}

module.exports = {
  available: () => !!canvasLib,
  nowPlayingCard,
  addedCard,
  listCard,
  clock,
  pickArt,
};
