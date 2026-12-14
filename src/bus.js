'use strict';

// Bus de eventos interno. La cola de música publica aquí lo que pasa
// (pista nueva, cola, inactivo, salto) y la API local lo reenvía al launcher.

const { EventEmitter } = require('events');

const bus = new EventEmitter();
bus.setMaxListeners(50);

module.exports = bus;
