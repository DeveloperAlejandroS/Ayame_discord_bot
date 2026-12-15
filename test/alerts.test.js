'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ChannelType } = require('discord.js');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ayame-al-'));
const { Alerts, pickDeals, freeGamesEmbed, dealsEmbed } = require('../src/alerts');
const { JsonStore } = require('../src/store');

const deal = (gameID, savings, extra = {}) => ({ gameID, dealID: `d${gameID}`, title: `Game ${gameID}`, savings: String(savings), normalPrice: '20', salePrice: '4', storeID: '1', steamRatingPercent: '90', ...extra });
const epicGame = (id, end = '2026-12-18T16:00:00.000Z') => ({ id, title: `Epic ${id}`, storeUrl: `https://store.epicgames.com/p/${id}`, origPrice: '$19.99', endDate: end });

function setup({ canSend = true, cfg = {} } = {}) {
  const sent = [];
  const channel = {
    id: '10', type: ChannelType.GuildText,
    permissionsFor: () => ({ has: () => canSend }),
    send: async p => { sent.push(p); },
  };
  const guild = { id: '1', name: 'Test', channels: { cache: new Map([['10', channel]]) }, members: { me: {} } };
  const client = { guilds: { cache: new Map([['1', guild]]) } };
  const settings = { get: () => ({ alertsChannelId: '10', alertFreeGames: true, alertDeals: true, dealsMinDiscount: 75, ...cfg }) };
  const store = new JsonStore(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ayame-al-')), 'alerts.json'));
  let epic = { now: [epicGame('a')], next: [] };
  let deals = [deal(1, 90), deal(2, 50), deal(3, 80)];
  const alerts = new Alerts({
    client, settings, store,
    fetchers: { epic: async () => epic, deals: async () => deals },
  });
  return { alerts, sent, store, setEpic: e => { epic = e; }, setDeals: d => { deals = d; } };
}

test('pickDeals: descuento mínimo, sin repetir juego ni lo ya visto, máx. 5', () => {
  const list = [deal(1, 90), deal(1, 95), deal(2, 74.6), deal(3, 74.4), deal(4, 99), ...Array.from({ length: 10 }, (_, i) => deal(10 + i, 80))];
  const picked = pickDeals(list, 75, { 4: '2026-12-01' });
  assert.deepEqual(picked.map(d => d.gameID), [1, 2, 10, 11, 12]);
});

test('publica lo nuevo y no lo repite', async () => {
  const { alerts, sent } = setup();
  const r1 = await alerts.run();
  assert.deepEqual(r1['1'], { free: 1, deals: 2 });
  assert.equal(sent.length, 2);
  const r2 = await alerts.run();
  assert.deepEqual(r2['1'], { free: 0, deals: 0 });
  assert.equal(sent.length, 2);
});

test('el mismo juego gratis vuelve a avisarse si es otra promoción', async () => {
  const { alerts, sent, setEpic } = setup({ cfg: { alertDeals: false } });
  await alerts.run();
  setEpic({ now: [epicGame('a', '2027-03-01T16:00:00.000Z')], next: [] });
  const r = await alerts.run();
  assert.equal(r['1'].free, 1);
  assert.equal(sent.length, 2);
});

test('sin permisos en el canal no publica y lo dice', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const { alerts, sent } = setup({ canSend: false });
  const r = await alerts.run();
  assert.match(r['1'].error, /canal/);
  assert.equal(sent.length, 0);
});

test('avisos apagados o sin canal: no consulta las tiendas', async () => {
  let called = false;
  const { alerts } = setup({ cfg: { alertsChannelId: null } });
  alerts.fetchers = { epic: async () => { called = true; }, deals: async () => { called = true; } };
  assert.deepEqual(await alerts.run(), {});
  assert.equal(called, false);
});

test('si una tienda falla, la otra sigue', async (t) => {
  t.mock.method(console, 'error', () => {});
  const { alerts } = setup();
  alerts.fetchers.epic = async () => { throw new Error('caída'); };
  const r = await alerts.run();
  assert.deepEqual(r['1'], { free: 0, deals: 2 });
});

test('olvida avisos viejos (45 días)', async () => {
  const { alerts, store } = setup({ cfg: { alertDeals: false } });
  await alerts.run();
  alerts.now = () => Date.now() + 46 * 24 * 3600 * 1000;
  await alerts.run(); // vuelve a avisar porque ya lo olvidó
  assert.equal(Object.keys(store.get('1').epic).length, 1);
});

test('embeds válidos', () => {
  assert.ok(freeGamesEmbed([epicGame('a')]).toJSON().description.includes('<t:'));
  assert.ok(dealsEmbed([deal(1, 90)], 75).toJSON().description.includes('−90%'));
});

// ── Datos para el launcher (GET /alerts, POST /alerts/config) ────────────────

function launcherSetup() {
  const saved = {};
  const defaults = { alertsChannelId: null, alertsEnabled: true, alertFreeGames: true, alertDeals: false, dealsMinDiscount: 75 };
  const settings = {
    get: id => ({ ...defaults, ...(saved[id] ?? {}) }),
    set: (id, patch) => { saved[id] = { ...(saved[id] ?? {}), ...patch }; return settings.get(id); },
  };
  const chan = (id, name, type, canSend = true, rawPosition = 0) => ({
    id, name, type, rawPosition, permissionsFor: () => ({ has: () => canSend }), send: async () => {},
  });
  const channels = new Map([
    ['200000', chan('200000', 'general', ChannelType.GuildText, true, 2)],
    ['100000', chan('100000', 'anuncios', ChannelType.GuildAnnouncement, true, 1)],
    ['300000', chan('300000', 'voz', ChannelType.GuildVoice)],
    ['400000', chan('400000', 'solo-lectura', ChannelType.GuildText, false)],
  ]);
  const guild = { id: '123456', name: 'Servidor', channels: { cache: channels }, members: { me: {} } };
  const client = { guilds: { cache: new Map([[guild.id, guild]]) } };
  const store = new JsonStore(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ayame-al-')), 'alerts.json'));
  const alerts = new Alerts({
    client, settings, store,
    fetchers: {
      epic: async () => ({ now: [{ ...epicGame('a'), thumb: 'https://img/a.png' }], next: [] }),
      deals: async () => [deal(1, 90, { thumb: 'https://img/1.png', salePrice: '1.99', normalPrice: '19.99' }), deal(2, 40)],
    },
  });
  return { alerts, saved };
}

test('overview: sin revisar aún, listas vacías y canales donde puede escribir', () => {
  const { alerts } = launcherSetup();
  const o = alerts.overview();
  assert.deepEqual(o.free, []);
  assert.deepEqual(o.deals, []);
  assert.equal(o.lastCheck, null);
  assert.deepEqual(o.guilds, [{
    guildId: '123456', guildName: 'Servidor', enabled: false, channelId: null, minDiscount: 75,
    channels: [{ id: '100000', name: 'anuncios' }, { id: '200000', name: 'general' }],
  }]);
});

test('run({ force }) consulta las tiendas aunque nadie tenga avisos y guarda lo encontrado', async () => {
  const { alerts } = launcherSetup();
  const r = await alerts.run({ force: true });
  assert.deepEqual(r, {}); // no publica en ningún sitio
  assert.ok(alerts.lastCheckOk);
  assert.ok(alerts.lastCheck);
  assert.deepEqual(alerts.found.free, [{ title: 'Epic a', url: 'https://store.epicgames.com/p/a', store: 'Epic Games', endsAt: '2026-12-18T16:00:00.000Z', image: 'https://img/a.png' }]);
  assert.deepEqual(alerts.found.deals[0], {
    title: 'Game 1', url: 'https://www.cheapshark.com/redirect?dealID=d1', store: 'Steam',
    discount: 90, price: 1.99, normalPrice: 19.99, image: 'https://img/1.png',
  });
  assert.equal(alerts.found.deals.length, 2); // sin servidores con ofertas no hay umbral
});

test('start: everyHours y nextCheck', () => {
  const { alerts } = launcherSetup();
  alerts.start(6);
  try {
    assert.equal(alerts.everyHours, 6);
    assert.ok(Date.parse(alerts.nextCheck) > Date.now());
  } finally {
    alerts.stop();
  }
  assert.equal(alerts.nextCheck, null);
});

test('configure: valida el canal y guarda con los nombres de settings', () => {
  const { alerts, saved } = launcherSetup();
  assert.throws(() => alerts.configure('999999', {}), e => e.status === 404);
  assert.throws(() => alerts.configure('123456', { channelId: '555555' }), e => e.status === 400);  // de otro servidor
  assert.throws(() => alerts.configure('123456', { channelId: '300000' }), e => e.status === 400);  // de voz
  assert.throws(() => alerts.configure('123456', { channelId: '400000' }), e => e.status === 400);  // sin permisos
  assert.throws(() => alerts.configure('123456', { enabled: true }), e => e.status === 400);        // sin canal
  assert.equal(saved['123456'], undefined);

  const g = alerts.configure('123456', { enabled: true, channelId: '200000', minDiscount: 80.4 });
  assert.deepEqual(saved['123456'], { alertsChannelId: '200000', alertsEnabled: true, dealsMinDiscount: 80 });
  assert.equal(g.enabled, true);
  assert.equal(g.channelId, '200000');
  assert.equal(g.minDiscount, 80);

  assert.equal(alerts.configure('123456', { enabled: false }).enabled, false); // pausa sin olvidar el canal
  assert.equal(saved['123456'].alertsChannelId, '200000');
  assert.equal(alerts.configure('123456', { channelId: null }).channelId, null);
});

test('avisos pausados: no se publican', async () => {
  const { alerts, sent } = setup({ cfg: { alertsEnabled: false } });
  assert.deepEqual(await alerts.run(), {});
  assert.equal(sent.length, 0);
});

test('start programa la primera revisión y stop la cancela', () => {
  const alerts = new Alerts({ client: { guilds: { cache: new Map() } }, settings: { get: () => ({}) }, dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ayame-al-')), now: () => 1000 });
  alerts.start(3);
  assert.equal(alerts.nextRunAt, 61_000);
  alerts.stop();
  assert.equal(alerts.nextRunAt, null);
});
