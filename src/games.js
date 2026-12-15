'use strict';

const { EmbedBuilder } = require('discord.js');
const { safeThumb, linkText } = require('./ui');
const { version: VERSION } = require('../package.json');
const cardMessages = require('./cardMessages');

const FETCH_TIMEOUT_MS = 10_000;
const fetchJson = async (url, label) => {
  const res = await fetch(url, {
    // CheapShark rechaza (400) las peticiones sin un User-Agent propio.
    headers: { 'User-Agent': `AyameDiscordBot/${VERSION} (+https://github.com/DeveloperAlejandroS/Ayame_discord_bot)` },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`${label} API error: ${res.status}`);
  return res.json();
};

// ── Colors ────────────────────────────────────────────────────────────────────

const COLORS = {
  epic:     0x2b2d31, // Epic dark
  steam:    0x1b2838, // Steam dark blue
  free:     0x57f287, // green
  deals:    0xfee75c, // yellow
  error:    0xed4245,
};

// ── Helpers ───────────────────────────────────────────────────────────────────

function formatPrice(price) {
  if (!price || price === 0) return '**FREE**';
  return `$${(price / 100).toFixed(2)}`;
}

function discountBar(pct) {
  const filled = Math.round(pct / 10);
  return `${'█'.repeat(filled)}${'░'.repeat(10 - filled)} ${pct}% off`;
}

// ── Epic Games Free ───────────────────────────────────────────────────────────

async function fetchEpicFreeGames() {
  const url = 'https://store-site-backend-static.ak.epicgames.com/freeGamesPromotions?locale=en-US&country=US&allowCountries=US';
  const data = await fetchJson(url, 'Epic');

  const elements = data?.data?.Catalog?.searchStore?.elements ?? [];

  const now  = [];
  const next = [];

  for (const game of elements) {
    const promos = game.promotions;
    if (!promos) continue;

    const title     = game.title;
    const slug      = game.catalogNs?.mappings?.[0]?.pageSlug ?? game.productSlug ?? '';
    const storeUrl  = slug ? `https://store.epicgames.com/en-US/p/${slug}` : 'https://store.epicgames.com/en-US/free-games';
    const thumb     = safeThumb(game.keyImages?.find(i => i.type === 'OfferImageWide')?.url ?? game.keyImages?.[0]?.url);
    const origPrice = game.price?.totalPrice?.fmtPrice?.originalPrice ?? 'Unknown';

    // Currently free
    const currentOffers = promos.promotionalOffers?.[0]?.promotionalOffers ?? [];
    if (currentOffers.some(o => o.discountSetting?.discountPercentage === 0)) {
      const endDate = currentOffers[0]?.endDate ?? null;
      const end = endDate ? new Date(endDate).toLocaleDateString() : '?';
      now.push({ id: game.id ?? title, title, storeUrl, thumb, origPrice, end, endDate });
    }

    // Upcoming free
    const upcomingOffers = promos.upcomingPromotionalOffers?.[0]?.promotionalOffers ?? [];
    if (upcomingOffers.some(o => o.discountSetting?.discountPercentage === 0)) {
      const start = upcomingOffers[0]?.startDate ? new Date(upcomingOffers[0].startDate).toLocaleDateString() : '?';
      next.push({ title, storeUrl, thumb, origPrice, start });
    }
  }

  return { now, next };
}

// ── CheapShark Free + Deals ───────────────────────────────────────────────────

async function fetchCheapSharkFree() {
  // storeID 1 = Steam, 25 = Epic, 11 = Humble, 6 = GOG
  return fetchJson('https://www.cheapshark.com/api/1.0/deals?upperPrice=0&pageSize=10&sortBy=recent', 'CheapShark');
}

/** Ofertas para los avisos: buenas notas en Steam, ordenadas por "Deal Rating". */
async function fetchAlertDeals() {
  return fetchJson('https://www.cheapshark.com/api/1.0/deals?pageSize=60&sortBy=Deal%20Rating&onSale=1&steamRating=75&lowerPrice=0.5', 'CheapShark');
}

async function fetchCheapSharkDeals() {
  return fetchJson('https://www.cheapshark.com/api/1.0/deals?pageSize=10&sortBy=savings&desc=1&lowerPrice=1', 'CheapShark');
}

const STORE_NAMES = {
  '1': 'Steam', '2': 'GamersGate', '3': 'GreenManGaming',
  '6': 'GOG', '7': 'Origin', '8': 'Uplay', '11': 'Humble',
  '13': 'ImperialGames', '14': 'WinGameStore', '25': 'Epic',
  '27': 'IndieGala', '28': 'Fanatical',
};

// ── !freegames command ────────────────────────────────────────────────────────

async function handleFreeGames(message) {
  const loading = await message.reply({
    embeds: [new EmbedBuilder().setColor(COLORS.free).setDescription('🔍 Fetching free games... 🎮')],
  });

  try {
    const [epic, cheapSharkFree] = await Promise.all([
      fetchEpicFreeGames(),
      fetchCheapSharkFree(),
    ]);

    const embeds = [];

    // ── Epic Now Free ──────────────────────────────────────────────────────────
    if (epic.now.length > 0) {
      const e = new EmbedBuilder()
        .setColor(COLORS.epic)
        .setAuthor({ name: '🎮 Epic Games — Free Right Now' })
        .setFooter({ text: 'Claim on the Epic Games Store!' });

      for (const g of epic.now) {
        e.addFields({
          name: `🆓 ${g.title}`,
          value: `~~${g.origPrice}~~ → **FREE**\n🔗 [Claim here](${g.storeUrl})\n📅 Until: \`${g.end}\``,
          inline: false,
        });
      }
      const firstThumb = epic.now.find(g => g.thumb)?.thumb;
      if (firstThumb) e.setThumbnail(firstThumb);
      embeds.push(e);
    }

    // ── Epic Next Free ─────────────────────────────────────────────────────────
    if (epic.next.length > 0) {
      const e = new EmbedBuilder()
        .setColor(COLORS.epic)
        .setAuthor({ name: '⏳ Epic Games — Coming Free Soon' });

      for (const g of epic.next) {
        e.addFields({
          name: `🔜 ${g.title}`,
          value: `~~${g.origPrice}~~ → **FREE soon**\n📅 From: \`${g.start}\``,
          inline: false,
        });
      }
      embeds.push(e);
    }

    // ── CheapShark Free ────────────────────────────────────────────────────────
    if (cheapSharkFree.length > 0) {
      const lines = cheapSharkFree.slice(0, 8).map(d => {
        const store = STORE_NAMES[d.storeID] ?? `Store #${d.storeID}`;
        const link  = `https://www.cheapshark.com/redirect?dealID=${d.dealID}`;
        return `🆓 **[${linkText(d.title)}](${link})** — ${store} ~~$${parseFloat(d.normalPrice).toFixed(2)}~~ → **FREE**`;
      });

      embeds.push(
        new EmbedBuilder()
          .setColor(COLORS.steam)
          .setAuthor({ name: '🛒 Steam & More — Free Right Now' })
          .setDescription(lines.join('\n'))
          .setFooter({ text: 'Via CheapShark • Prices may vary by region' })
      );
    }

    // Tarjeta dibujada con todo junto (si están activas)
    const items = [
      ...epic.now.map(g => cardMessages.epicItem(g)),
      ...cheapSharkFree.slice(0, 8).map(d => cardMessages.cheapFreeItem(d)),
      ...epic.next.map(g => cardMessages.epicItem(g, true)),
    ].slice(0, 10);
    const card = await cardMessages.listMessage({
      heading: 'Free games', label: 'Claim them before they end',
      footer: 'Epic Games · CheapShark', items, name: 'freegames.png',
    });
    if (card) return loading.edit(card);

    if (embeds.length === 0) {
      return loading.edit({
        embeds: [new EmbedBuilder().setColor(COLORS.error).setDescription('No free games found right now~ 😢 Check back later!')],
      });
    }

    await loading.edit({ embeds, components: [] });

  } catch (err) {
    console.error('[freegames]', err.message);
    await loading.edit({
      embeds: [new EmbedBuilder().setColor(COLORS.error).setDescription('Fuē... Yo couldn\'t fetch free games right now 🥺 Try again later!')],
    }).catch(() => {});
  }
}

// ── !deals command ────────────────────────────────────────────────────────────

async function handleDeals(message) {
  const loading = await message.reply({
    embeds: [new EmbedBuilder().setColor(COLORS.deals).setDescription('🔍 Fetching best deals... 💰')],
  });

  try {
    const deals = await fetchCheapSharkDeals();

    if (!deals.length) {
      return loading.edit({
        embeds: [new EmbedBuilder().setColor(COLORS.error).setDescription('No deals found right now~ 😢')],
      });
    }

    // Sort by savings descending, take top 10
    const top = deals
      .sort((a, b) => parseFloat(b.savings) - parseFloat(a.savings))
      .slice(0, 10);

    const card = await cardMessages.listMessage({
      heading: 'Top deals', label: 'Sorted by discount',
      footer: 'Via CheapShark · prices may vary by region', items: top.map(cardMessages.dealItem),
    });
    if (card) return loading.edit(card);

    const lines = top.map((d, i) => {
      const store    = STORE_NAMES[d.storeID] ?? `Store #${d.storeID}`;
      const pct      = Math.round(parseFloat(d.savings));
      const link     = `https://www.cheapshark.com/redirect?dealID=${d.dealID}`;
      const original = `$${parseFloat(d.normalPrice).toFixed(2)}`;
      const sale     = `$${parseFloat(d.salePrice).toFixed(2)}`;
      const bar      = discountBar(pct);
      return `**${i + 1}. [${linkText(d.title)}](${link})**\n${store} — ~~${original}~~ → **${sale}**\n\`${bar}\``;
    });

    const embed = new EmbedBuilder()
      .setColor(COLORS.deals)
      .setAuthor({ name: '🔥 Top 10 Deals Right Now' })
      .setDescription(lines.join('\n\n'))
      .setFooter({ text: 'Via CheapShark • Sorted by discount % • Prices may vary by region' })
      .setTimestamp();

    await loading.edit({ embeds: [embed] });

  } catch (err) {
    console.error('[deals]', err.message);
    await loading.edit({
      embeds: [new EmbedBuilder().setColor(COLORS.error).setDescription('Fuē... Yo couldn\'t fetch deals right now 🥺 Try again later!')],
    }).catch(() => {});
  }
}

module.exports = {
  handleFreeGames, handleDeals,
  fetchEpicFreeGames, fetchAlertDeals, STORE_NAMES, COLORS: COLORS, discountBar,
};
