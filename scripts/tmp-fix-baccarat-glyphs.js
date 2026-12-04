const fs = require('fs');
const p = 'src/app.js';
let t = fs.readFileSync(p, 'utf8');
const before = t;
t = t.replace('<text x="35" y="82" font-size="22" text-anchor="middle" font-family="sans-serif">\uFFFD\uFFFD</text>', '<text x="35" y="82" font-size="22" text-anchor="middle" font-family="sans-serif">\u2660</text>');
t = t.replace('<text x="85" y="82" font-size="22" text-anchor="middle" font-family="sans-serif">\uFFFD\uFFFD</text>', '<text x="85" y="82" font-size="22" text-anchor="middle" font-family="sans-serif">\u2663</text>');
if (t === before) { console.error('no change'); process.exit(1); }
fs.writeFileSync(p, t, 'utf8');
console.log('baccarat glyphs fixed');
