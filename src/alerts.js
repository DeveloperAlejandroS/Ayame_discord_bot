'use strict';

// Avisos automáticos en un canal: juegos gratis de Epic y ofertas buenas.
// Cada pocas horas se revisan las tiendas y se publica solo lo nuevo; lo ya
// avisado se recuerda por servidor en data/alerts.json durante 45 días.

const path = require('path');
const { EmbedBuilder, ChannelType, PermissionFlagsBits } = require('discord.js');
const { JsonStore } = require('./store');
const { linkText, safeThumb } = require('./ui');
const games = require('./games');

const REMEMBER_MS = 45 * 24 * 60 * 60 * 1000;
const MAX_DEALS_PER_POST = 5;

/** Ofertas que merecen aviso: descuento mínimo y sin repetir juego. */
function pickDeals(deals, minDiscount, seen = {}) {
  const out = [];
  const taken = new Set();
  for (const d of deals ?? []) {
    const pct = Math.round(parseFloat(d.savings));
    const key = String(d.gameID ?? d.title);
    if (!(pct >= minDiscount) || seen[key] || taken.has(key)) continue;
    taken.add(key);
    out.push(d);
    if (out.length >= MAX_DEALS_PER_POST) break;
  }
  return out;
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
  }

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
    if (!ch || ![ChannelType.GuildText, ChannelType.GuildAnnouncement].includes(ch.type)) return null;
    const perms = ch.permissionsFor(guild.members.me);
    if (!perms?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks])) return null;
    return ch;
  }

  /**
   * Revisa y publica lo nuevo en los servidores con avisos.
   * @param {{ guildIds?: string[] }} [opts]
   * @returns {Promise<Record<string, { free: number, deals: number, error?: string }>>}
   */
  async run({ guildIds } = {}) {
    if (this._running) return {};
    this._running = true;
    const results = {};
    try {
      const guilds = [...this.client.guilds.cache.values()]
        .filter(g => !guildIds || guildIds.includes(g.id))
        .map(g => ({ guild: g, cfg: this.settings.get(g.id) }))
        .filter(({ cfg }) => cfg.alertsChannelId && (cfg.alertFreeGames || cfg.alertDeals));
      if (!guilds.length) return results;

      const wantEpic  = guilds.some(({ cfg }) => cfg.alertFreeGames);
      const wantDeals = guilds.some(({ cfg }) => cfg.alertDeals);
      const [epic, deals] = await Promise.all([
        wantEpic  ? this.fetchers.epic().catch(err => { console.error('[Alerts] Epic:', err.message); return null; }) : null,
        wantDeals ? this.fetchers.deals().catch(err => { console.error('[Alerts] CheapShark:', err.message); return null; }) : null,
      ]);

      for (const { guild, cfg } of guilds) {
        const r = results[guild.id] = { free: 0, deals: 0 };
        const channel = this._channel(guild, cfg.alertsChannelId);
        if (!channel) { r.error = 'no puedo escribir en el canal de avisos'; console.warn(`[Alerts] "${guild.name}": ${r.error}`); continue; }
        const seen = this._seen(guild.id);
        const stamp = new Date(this.now()).toISOString();

        if (cfg.alertFreeGames && epic) {
          const fresh = epic.now.filter(g => !seen.epic[`${g.id}|${g.endDate ?? ''}`]);
          if (fresh.length) {
            await channel.send({ embeds: [freeGamesEmbed(fresh)] });
            for (const g of fresh) seen.epic[`${g.id}|${g.endDate ?? ''}`] = stamp;
            r.free = fresh.length;
          }
        }
        if (cfg.alertDeals && deals) {
          const picked = pickDeals(deals, cfg.dealsMinDiscount, seen.deals);
          if (picked.length) {
            await channel.send({ embeds: [dealsEmbed(picked, cfg.dealsMinDiscount)] });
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

  /** Primera revisión al minuto de arrancar y luego cada `everyHours`. */
  start(everyHours = 3) {
    this.stop();
    const schedule = ms => {
      this.nextRunAt = this.now() + ms;
      this._timer = setTimeout(tick, ms);
      this._timer.unref?.();
    };
    const tick = () => this.run().then(r => { this.lastRunAt = this.now(); this.lastResults = r; })
      .finally(() => schedule(everyHours * 3600 * 1000));
    schedule(60_000);
  }

  stop() { clearTimeout(this._timer); this._timer = null; this.nextRunAt = null; }
}

let instance = null;
function setAlerts(a) { instance = a; }
function getAlerts() { return instance; }

module.exports = { Alerts, pickDeals, freeGamesEmbed, dealsEmbed, setAlerts, getAlerts };
