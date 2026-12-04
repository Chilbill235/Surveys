const fs = require('fs');
const p = 'public/../src/app.js';
let t = fs.readFileSync(p, 'utf8');
const before = t;
t = t.replace("dragon_tiger: { name: 'Dragon Tiger', icon: '🝉'", "dragon_tiger: { name: 'Dragon Tiger', icon: '🐉'");
t = t.replace(/rps: \{ name: 'Rock Paper Scissors', icon: '[^']*'/, "rps: { name: 'Rock Paper Scissors', icon: '✂️'");
t = t.replace('<text x="35" y="72" font-size="30" text-anchor="middle" font-family="sans-serif">🝉</text>', '<text x="35" y="72" font-size="30" text-anchor="middle" font-family="sans-serif">🐉</text>');
t = t.replace('<text x="85" y="72" font-size="30" text-anchor="middle" font-family="sans-serif">🝯</text>', '<text x="85" y="72" font-size="30" text-anchor="middle" font-family="sans-serif">🐅</text>');
t = t.replace(/<text x="30" y="54" font-size="32" text-anchor="middle" font-family="sans-serif">[^<]*<\/text><text x="60" y="94" font-size="32" text-anchor="middle" font-family="sans-serif">[^<]*<\/text><text x="90" y="54" font-size="32" text-anchor="middle" font-family="sans-serif">[^<]*<\/text>/, '<text x="30" y="54" font-size="32" text-anchor="middle" font-family="sans-serif">✊</text><text x="60" y="94" font-size="32" text-anchor="middle" font-family="sans-serif">✋</text><text x="90" y="54" font-size="32" text-anchor="middle" font-family="sans-serif">✌</text>');
if (t === before) { console.error('No replacement made'); process.exit(1); }
fs.writeFileSync(p, t, 'utf8');
console.log('app.js game glyphs fixed');
