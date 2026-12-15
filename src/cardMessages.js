'use strict';

// Une las tarjetas dibujadas (cards.js) con Discord: arma el mensaje (imagen +
// botones). Si las tarjetas están desactivadas o fallan, devuelve null y quien
// llama manda los embeds de siempre.

const { AttachmentBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const cards = require('./cards');
const { config } = require('./config');

const enabled = () => config.cards.enabled && cards.available();

// Nombres de tienda de CheapShark (los mismos que games.js, sin depender de él).
const STORE_NAMES = {
  '1': 'Steam', '2': 'GamersGate', '3': 'GreenManGaming',
  '6': 'GOG', '7': 'Origin', '8': 'Uplay', '11': 'Humble',
  '13': 'ImperialGames', '14': 'WinGameStore', '25': 'Epic',
  '27': 'IndieGala', '28': 'Fanatical',
};

const money = v => `$${(parseFloat(v) || 0).toFixed(2)}`;

/**
 * Portadas candidatas de una oferta, de mejor a peor. CheapShark da una
 * miniatura pequeña (capsule_231x87); su versión "header" se ve mejor si existe.
 * (steamAppID no sirve: a veces es el id de un paquete, no del juego.)
 */
function dealImage(d) {
  const thumb = typeof d.thumb === 'string' && d.thumb.startsWith('https://') ? d.thumb : null;
  if (!thumb) return null;
  const big = thumb.replace(/capsule_(?:sm_120|231x87)\.jpg/, 'header.jpg');
  return big !== thumb ? [big, thumb] : [thumb];
}

/** Oferta de CheapShark → fila de la tarjeta. */
function dealItem(d) {
  const rating = d.steamRatingPercent && d.steamRatingPercent !== '0' ? `${d.steamRatingPercent}% positive` : null;
  return {
    title:    d.title,
    store:    STORE_NAMES[d.storeID] ?? `Store #${d.storeID}`,
    note:     rating,
    price:    money(d.salePrice),
    was:      money(d.normalPrice),
    discount: Math.round(parseFloat(d.savings) || 0),
    image:    dealImage(d),
    url:      `https://www.cheapshark.com/redirect?dealID=${encodeURIComponent(d.dealID)}`,
  };
}

/** Juego gratis de CheapShark (precio 0) → fila. */
function cheapFreeItem(d) {
  return { ...dealItem(d), price: 'FREE', discount: null, note: 'free right now' };
}

/** Juego gratis de Epic (games.fetchEpicFreeGames) → fila. */
function epicItem(g, upcoming = false) {
  const when = upcoming ? g.start : g.end;
  return {
    title:    g.title,
    store:    'Epic Games',
    note:     when ? `${upcoming ? 'from' : 'until'} ${when}` : null,
    price:    upcoming ? 'SOON' : 'FREE',
    was:      g.origPrice && g.origPrice !== '0' ? g.origPrice : null,
    discount: null,
    image:    g.thumb ?? null,
    url:      upcoming ? null : g.storeUrl,
  };
}

/** Botones de enlace ("1 · Título") para las filas que tienen URL. */
function linkRows(items) {
  const buttons = items
    .map((it, i) => ({ it, i }))
    .filter(({ it }) => it.url && /^https:\/\//.test(it.url))
    .slice(0, 25)
    .map(({ it, i }) => new ButtonBuilder()
      .setStyle(ButtonStyle.Link)
      .setURL(it.url)
      .setLabel(`${i + 1} · ${String(it.title).slice(0, 70)}`));
  const rows = [];
  for (let i = 0; i < buttons.length; i += 5) rows.push(new ActionRowBuilder().addComponents(buttons.slice(i, i + 5)));
  return rows;
}

/**
 * Mensaje con la tarjeta de lista (ofertas o juegos gratis), o null si no hay
 * tarjetas o falla el dibujo.
 */
async function listMessage({ heading, label, footer, items, name = 'deals' }) {
  if (!enabled() || !items?.length) return null;
  try {
    const shown = items.slice(0, 10);
    const png = await cards.listCard({ heading, label, footer, items: shown, artDir: config.cards.artDir });
    return {
      content: null,
      embeds: [],
      files: [new AttachmentBuilder(png, { name: `${String(name).replace(/\.\w+$/, '')}.${cards.EXT}` })],
      attachments: [],
      components: linkRows(shown),
    };
  } catch (err) {
    console.warn('[Cards] No se pudo dibujar la tarjeta:', err.message);
    return null;
  }
}

/**
 * Imagen de "Now playing" para la cola, o null (sin tarjetas o si falla).
 * @param {import('./MusicQueue')} queue
 * @param {boolean} paused
 * @param {'off'|'track'|'queue'} loop
 */
async function nowPlayingFile(queue, paused, loop) {
  if (!enabled() || !queue?.current) return null;
  const t = queue.current;
  try {
    const png = await cards.nowPlayingCard({
      title:       t.title,
      requester:   t.requester,
      thumbnail:   t.thumbnail,
      positionSec: queue.positionSec ?? 0,
      durationSec: t.durationSec ?? 0,
      paused,
      loop,
      volume:      queue.volume ?? 100,
      filter:      queue.filter ?? null,
      autoplay:    !!queue.autoplay,
      upNext:      queue.tracks.slice(0, 2).map(x => x.title),
      queueCount:  queue.tracks.length,
      artDir:      config.cards.artDir,
    });
    return new AttachmentBuilder(png, { name: `nowplaying.${cards.EXT}` });
  } catch (err) {
    console.warn('[Cards] No se pudo dibujar "Now playing":', err.message);
    return null;
  }
}

/** Imagen de "Added to queue", o null (sin tarjetas o si falla). */
async function addedFile(track, position) {
  if (!enabled() || !track) return null;
  try {
    const png = await cards.addedCard({
      title: track.title, thumbnail: track.thumbnail, position,
      duration: track.duration, requester: track.requester,
    });
    return new AttachmentBuilder(png, { name: `added.${cards.EXT}` });
  } catch (err) {
    console.warn('[Cards] No se pudo dibujar "Added to queue":', err.message);
    return null;
  }
}

module.exports = { addedFile, enabled, listMessage, nowPlayingFile, dealItem, cheapFreeItem, epicItem, linkRows, dealImage };
