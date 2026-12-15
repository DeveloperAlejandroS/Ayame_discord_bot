'use strict';

// Avisos automáticos en un canal: juegos gratis de Epic y ofertas buenas.
// Cada pocas horas se revisan las tiendas y se publica solo lo nuevo; lo ya
// avisado se recuerda por servidor en data/alerts.json durante 45 días.

const path = require('path');
const { EmbedBuilder, ChannelType, PermissionFlagsBits } = require('discord.js');
const { JsonStore } = require('./store');
const { linkText, safeThumb } = require('./ui');
const games = require('./games');
const cardMessages = require('./cardMessages');

const REMEMBER_MS = 45 * 24 * 60 * 60 * 1000;
const MAX_DEALS_PER_POST = 5;
const MAX_DEALS_CACHED = 20; // ofertas que se guardan para el launcher (GET /alerts)
const SNOWFLAKE = /^\d{5,25}$/;
const TEXT_TYPES = [ChannelType.GuildText, ChannelType.GuildAnnouncement];

/** Error con código HTTP, para que la API responda 400/404/409. */
class AlertsError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

/** Ofertas que merecen aviso: descuento mínimo y sin repetir juego. */
function pickDeals(deals, minDiscount, seen = {}, max = MAX_DEALS_PER_POST) {
  const out = [];
  const taken = new Set();
  for (const d of deals ?? []) {
    const pct = Math.round(parseFloat(d.savings));
    const key = String(d.gameID ?? d.title);
    if (!(pct >= minDiscount) || seen[key] || taken.has(key)) continue;
    taken.add(key);
    out.push(d);
    if (out.length >= max) break;
  }
  return out;
}

/** Juego gratis con la forma que usa la API del launcher. */
function freeGameInfo(g) {
  return { title: g.title, url: g.storeUrl, store: 'Epic Games', endsAt: g.endDate ?? null, image: g.thumb ?? null };
}

/** Oferta de CheapShark con la forma que usa la API del launcher. */
function dealInfo(d) {
  const num = v => Math.round((parseFloat(v) || 0) * 100) / 100;
  return {
    title:       d.title,
    url:         `https://www.cheapshark.com/redirect?dealID=${encodeURIComponent(d.dealID)}`,
    store:       games.STORE_NAMES[d.storeID] ?? `Store #${d.storeID}`,
    discount:    Math.round(parseFloat(d.savings) || 0),
    price:       num(d.salePrice),
    normalPrice: num(d.normalPrice),
    image:       safeThumb(d.thumb) ?? null,
  };
}

function freeGamesEmbed(list) {
  const e = new EmbedBuilder()
    .setColor(games.COLORS.free)
    .setAuthor({ name: '🎁 Free on Epic Games right now!' })
    .setDescription(list.map(g =>
      `🆓 **[${linkText(g.title)}](${g.storeUrl})** — ~~${g.origPrice}~~ → **FREE**` +
      (g.endDate ? ` · until <t:${Math.floor(Date.parse(g.endDate) / 1000)}:f>` : '')).join('\n'))
    .setFooter({ text: 'Claim it before it ends~ 🌸' })
    .setTimestamp();
  const thumb = safeThumb(list.find(g => g.thumb)?.thumb);
  if (thumb) e.setImage(thumb);
  return e;
}

function dealsEmbed(list, minDiscount) {
  const lines = list.map(d => {
    const store = games.STORE_NAMES[d.storeID] ?? `Store #${d.storeID}`;
    const pct = Math.round(parseFloat(d.savings));
    const rating = d.steamRatingPercent && d.steamRatingPercent !== '0' ? ` · 👍 ${d.steamRatingPercent}%` : '';
    return `**[${linkText(d.title)}](https://www.cheapshark.com/redirect?dealID=${encodeURIComponent(d.dealID)})**\n` +
      `${store} — ~~$${parseFloat(d.normalPrice).toFixed(2)}~~ → **$${parseFloat(d.salePrice).toFixed(2)}** (−${pct}%)${rating}`;
  });
  return new EmbedBuilder()
    .setColor(games.COLORS.deals)
    .setAuthor({ name: `🔥 Good deals (−${minDiscount}% or more)` })
    .setDescription(lines.join('\n\n'))
    .setFooter({ text: 'Via CheapShark · prices may vary by region' })
    .setTimestamp();
}

class Alerts {
  /**
   * @param {object} o
   * @param {import('discord.js').Client} o.client
   * @param {{ get(id: string): object }} o.settings ajustes por servidor
   * @param {string} [o.dataDir]
   * @param {JsonStore} [o.store]
   * @param {{ epic: Function, deals: Function }} [o.fetchers]
   */
  constructor({ client, settings, dataDir, store, fetchers, now = () => Date.now() }) {
    this.client = client;
    this.settings = settings;
    this.store = store ?? new JsonStore(path.join(dataDir, 'alerts.json'));
    this.fetchers = fetchers ?? { epic: games.fetchEpicFreeGames, deals: games.fetchAlertDeals };
    this.now = now;
    this._timer = null;
    this._running = false;
    // Lo que encontró la última revisión (para el launcher).
    this.everyHours = 3;
    this.lastCheck = null; // ISO
    this.nextCheck = null; // ISO
    this.found = { free: [], deals: [] };
    this.lastCheckOk = false; // la última revisión pudo leer al menos una tienda
  }

  /** true mientras hay una revisión en marcha. */
  get running() { return this._running; }

  _seen(guildId) {
    const s = this.store.get(guildId) ?? {};
    return { epic: this._prune({ ...(s.epic ?? {}) }), deals: this._prune({ ...(s.deals ?? {}) }) };
  }

  _prune(map) {
    const limit = this.now() - REMEMBER_MS;
    for (const [k, at] of Object.entries(map)) if (Date.parse(at) < limit) delete map[k];
    return map;
  }

  _channel(guild, id) {
    const ch = id && guild.channels.cache.get(id);
    if (!ch || !TEXT_TYPES.includes(ch.type)) return null;
    const perms = ch.permissionsFor(guild.members.me);
    if (!perms?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks])) return null;
    return ch;
  }

  /**
   * Revisa y publica lo nuevo en los servidores con avisos.
   * Con `force` se consultan las dos tiendas aunque ningún servidor tenga
   * avisos, para que el launcher vea qué hay (solo se publica donde toca).
   * @param {{ guildIds?: string[], force?: boolean }} [opts]
   * @returns {Promise<Record<string, { free: number, deals: number, error?: string }>>}
   */
  async run({ guildIds, force = false } = {}) {
    if (this._running) return {};
    this._running = true;
    const results = {};
    try {
      const guilds = [...this.client.guilds.cache.values()]
        .filter(g => !guildIds || guildIds.includes(g.id))
        .map(g => ({ guild: g, cfg: this.settings.get(g.id) }))
        .filter(({ cfg }) => cfg.alertsEnabled !== false && cfg.alertsChannelId && (cfg.alertFreeGames || cfg.alertDeals));
      if (!guilds.length && !force) return results;

      const wantEpic  = force || guilds.some(({ cfg }) => cfg.alertFreeGames);
      const wantDeals = force || guilds.some(({ cfg }) => cfg.alertDeals);
      const [epic, deals] = await Promise.all([
        wantEpic  ? this.fetchers.epic().catch(err => { console.error('[Alerts] Epic:', err.message); return null; }) : null,
        wantDeals ? this.fetchers.deals().catch(err => { console.error('[Alerts] CheapShark:', err.message); return null; }) : null,
      ]);
      this._remember(epic, deals, guilds);

      for (const { guild, cfg } of guilds) {
        const r = results[guild.id] = { free: 0, deals: 0 };
        const channel = this._channel(guild, cfg.alertsChannelId);
        if (!channel) { r.error = 'no puedo escribir en el canal de avisos'; console.warn(`[Alerts] "${guild.name}": ${r.error}`); continue; }
        const seen = this._seen(guild.id);
        const stamp = new Date(this.now()).toISOString();

        if (cfg.alertFreeGames && epic) {
          const fresh = epic.now.filter(g => !seen.epic[`${g.id}|${g.endDate ?? ''}`]);
          if (fresh.length) {
            const card = await cardMessages.listMessage({
              heading: 'Free on Epic', label: 'Free right now',
              footer: 'Claim it before it ends~', items: fresh.map(g => cardMessages.epicItem(g)), name: 'freegames.png',
            });
            const { attachments, ...cardMsg } = card ?? {};
            await channel.send(card ? cardMsg : { embeds: [freeGamesEmbed(fresh)] });
            for (const g of fresh) seen.epic[`${g.id}|${g.endDate ?? ''}`] = stamp;
            r.free = fresh.length;
          }
        }
        if (cfg.alertDeals && deals) {
          const picked = pickDeals(deals, cfg.dealsMinDiscount, seen.deals);
          if (picked.length) {
            const card = await cardMessages.listMessage({
              heading: 'Good deals', label: `−${cfg.dealsMinDiscount}% or more`,
              footer: 'Via CheapShark · prices may vary by region', items: picked.map(cardMessages.dealItem),
            });
            const { attachments, ...cardMsg } = card ?? {};
            await channel.send(card ? cardMsg : { embeds: [dealsEmbed(picked, cfg.dealsMinDiscount)] });
            for (const d of picked) seen.deals[String(d.gameID ?? d.title)] = stamp;
            r.deals = picked.length;
          }
        }
        this.store.set(guild.id, { epic: seen.epic, deals: seen.deals });
        if (r.free || r.deals) console.log(`[Alerts] "${guild.name}": ${r.free} gratis, ${r.deals} ofertas`);
      }
      this.store.flush();
    } catch (err) {
      console.error('[Alerts]', err.message);
    } finally {
      this._running = false;
    }
    return results;
  }

  /** Guarda lo encontrado (si una tienda falló, se queda lo anterior). */
  _remember(epic, deals, guilds) {
    if (epic) this.found.free = (epic.now ?? []).map(freeGameInfo);
    if (deals) {
      // Umbral: el más bajo de los servidores con ofertas; si no hay, todas.
      const mins = guilds.filter(({ cfg }) => cfg.alertDeals).map(({ cfg }) => cfg.dealsMinDiscount);
      const min = mins.length ? Math.min(...mins) : 0;
      this.found.deals = pickDeals(deals, min, {}, MAX_DEALS_CACHED).map(dealInfo);
    }
    this.lastCheckOk = !!(epic || deals);
    if (epic || deals) this.lastCheck = new Date(this.now()).toISOString();
  }

  /** Primera revisión al minuto de arrancar y luego cada `everyHours`. */
  start(everyHours = 3) {
    this.stop();
    this.everyHours = everyHours;
    const schedule = ms => {
      this.nextRunAt = this.now() + ms;
      this.nextCheck = new Date(this.nextRunAt).toISOString();
      this._timer = setTimeout(tick, ms);
      this._timer.unref?.();
    };
    const tick = () => this.run().then(r => { this.lastRunAt = this.now(); this.lastResults = r; })
      .finally(() => schedule(everyHours * 3600 * 1000));
    schedule(60_000);
  }

  stop() { clearTimeout(this._timer); this._timer = null; this.nextCheck = null; this.nextRunAt = null; }

  // ── Para la API del launcher ──────────────────────────────────────────────

  /** Canales de texto del servidor donde el bot puede publicar avisos. */
  _textChannels(guild) {
    return [...guild.channels.cache.values()]
      .filter(ch => this._channel(guild, ch.id))
      .sort((a, b) => (a.rawPosition ?? a.position ?? 0) - (b.rawPosition ?? b.position ?? 0))
      .map(ch => ({ id: ch.id, name: ch.name }));
  }

  /** Ajustes de avisos de un servidor, con la forma de GET /alerts. */
  guildInfo(guild) {
    const cfg = this.settings.get(guild.id);
    return {
      guildId:     guild.id,
      guildName:   guild.name,
      enabled:     cfg.alertsEnabled !== false && !!cfg.alertsChannelId,
      channelId:   cfg.alertsChannelId ?? null,
      minDiscount: cfg.dealsMinDiscount,
      channels:    this._textChannels(guild),
    };
  }

  /** Respuesta completa de GET /alerts. */
  overview() {
    return {
      everyHours: this.everyHours,
      lastCheck:  this.lastCheck,
      nextCheck:  this.nextCheck,
      free:       this.found.free,
      deals:      this.found.deals,
      guilds:     [...this.client.guilds.cache.values()].map(g => this.guildInfo(g)),
    };
  }

  /**
   * Cambia los avisos de un servidor (POST /alerts/config).
   * @param {string} guildId
   * @param {{ enabled?: boolean, channelId?: string|null, minDiscount?: number }} patch
   * @throws {AlertsError} 404 si no existe el servidor, 400 si el canal no vale
   */
  configure(guildId, { enabled, channelId, minDiscount } = {}) {
    const guild = this.client.guilds.cache.get(guildId);
    if (!guild) throw new AlertsError(404, 'servidor desconocido');
    const cfg = this.settings.get(guildId);
    const patch = {};

    if (channelId !== undefined) {
      if (channelId !== null) {
        if (!SNOWFLAKE.test(channelId)) throw new AlertsError(400, '"channelId" no es un id válido');
        const ch = guild.channels.cache.get(channelId);
        if (!ch) throw new AlertsError(400, 'ese canal no es de este servidor');
        if (!TEXT_TYPES.includes(ch.type)) throw new AlertsError(400, 'ese canal no es de texto');
        if (!this._channel(guild, channelId)) throw new AlertsError(400, 'no puedo publicar en ese canal (faltan permisos)');
      }
      patch.alertsChannelId = channelId;
    }
    if (enabled !== undefined) {
      const channel = channelId !== undefined ? channelId : cfg.alertsChannelId;
      if (enabled && !channel) throw new AlertsError(400, 'para activar los avisos hace falta "channelId"');
      patch.alertsEnabled = !!enabled;
    }
    if (minDiscount !== undefined) patch.dealsMinDiscount = Math.round(minDiscount);

    if (Object.keys(patch).length) this.settings.set(guildId, patch);
    return this.guildInfo(guild);
  }
}

let instance = null;
function setAlerts(a) { instance = a; }
function getAlerts() { return instance; }

module.exports = { Alerts, AlertsError, pickDeals, freeGamesEmbed, dealsEmbed, freeGameInfo, dealInfo, setAlerts, getAlerts };
