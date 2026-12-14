'use strict';
// Comprueba la sintaxis de todos los archivos de src/ (lo usa la CI).
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const dir = path.join(__dirname, '..', 'src');
for (const f of fs.readdirSync(dir).filter(f => f.endsWith('.js'))) {
  execFileSync(process.execPath, ['--check', path.join(dir, f)], { stdio: 'inherit' });
}
console.log('Sintaxis OK');
