'use strict';

const test = require('node:test');
const assert = require('node:assert');
const cards = require('../src/cards');
const cm = require('../src/cardMessages');

// Las tarjetas salen en JPEG (FF D8 FF).
const isPng = buf => Buffer.isBuffer(buf) && buf.length > 1000 && buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF;

test('cards: la librería de dibujo está disponible', () => {
  assert.strictEqual(cards.available(), true);
});

test('cards: "Now playing" sin portada ni arte da un PNG', async () => {
  const png = await cards.nowPlayingCard({
    title: 'Una canción con un título bastante largo para partirlo en dos líneas (Official Video)',
    requester: 'tester', positionSec: 30, durationSec: 200, loop: 'queue', volume: 80,
    upNext: ['A', 'B', 'C'], queueCount: 3, artDir: null,
  });
  assert.ok(isPng(png));
});

test('cards: "Now playing" en directo (sin duración) y en pausa', async () => {
  const png = await cards.nowPlayingCard({ title: 'Radio', durationSec: 0, positionSec: 75, paused: true });
  assert.ok(isPng(png));
});

test('cards: tarjeta de lista con imágenes que no cargan usa el relleno', async () => {
  const png = await cards.listCard({
    heading: 'Good deals', label: '−75% or more', footer: 'test',
    items: [
      { title: 'Juego 1', store: 'Steam', price: '$1.99', was: '$19.99', discount: 90, image: ['/no/existe.png'] },
      { title: 'Juego 2', store: 'Epic Games', price: 'FREE', image: null },
    ],
  });
  assert.ok(isPng(png));
});

test('cards: reloj', () => {
  assert.strictEqual(cards.clock(0), '0:00');
  assert.strictEqual(cards.clock(83), '1:23');
  assert.strictEqual(cards.clock(3725), '1:02:05');
});

test('cardMessages: oferta → fila con portada grande y enlace', () => {
  const it = cm.dealItem({
    title: 'X', storeID: '1', dealID: 'a b', salePrice: '1.5', normalPrice: '10', savings: '85.2',
    steamRatingPercent: '91', thumb: 'https://shared.fastly.steamstatic.com/x/subs/1/capsule_231x87.jpg?t=1',
  });
  assert.strictEqual(it.price, '$1.50');
  assert.strictEqual(it.was, '$10.00');
  assert.strictEqual(it.discount, 85);
  assert.strictEqual(it.store, 'Steam');
  assert.strictEqual(it.note, '91% positive');
  assert.deepStrictEqual(it.image, ['https://shared.fastly.steamstatic.com/x/subs/1/header.jpg?t=1', 'https://shared.fastly.steamstatic.com/x/subs/1/capsule_231x87.jpg?t=1']);
  assert.ok(it.url.endsWith('dealID=a%20b'));
});

test('cardMessages: botones de enlace, 5 por fila y solo https', () => {
  const items = Array.from({ length: 7 }, (_, i) => ({ title: `G${i}`, url: `https://e.com/${i}` }));
  items.push({ title: 'sin enlace', url: null });
  const rows = cm.linkRows(items);
  assert.strictEqual(rows.length, 2);
  assert.strictEqual(rows[0].components.length, 5);
  assert.strictEqual(rows[1].components.length, 2);
});

test('cardMessages: mensaje de lista lleva imagen y sin embeds', async () => {
  const msg = await cm.listMessage({ heading: 'H', label: 'L', items: [{ title: 'A', price: '$1', url: 'https://e.com' }] });
  assert.ok(msg);
  assert.deepStrictEqual(msg.embeds, []);
  assert.strictEqual(msg.files.length, 1);
  assert.strictEqual(msg.components.length, 1);
});

test('cardMessages: lista vacía → null (se usan los embeds)', async () => {
  assert.strictEqual(await cm.listMessage({ heading: 'H', items: [] }), null);
});

test('cards: tarjeta "Added to queue" da un PNG', async () => {
  const png = await cards.addedCard({ title: 'The Living Tombstone - Discord (Lyrics Video)', position: 2, duration: '3:15', requester: 'tester' });
  assert.ok(isPng(png));
});
