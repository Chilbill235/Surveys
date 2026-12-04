const fs = require('fs');
let content = fs.readFileSync('C:\\Websites\\Crypto-Casino\\src\\services\\casino.js', 'utf8');

content = content.split("const SUITS = ['?', '?', '?', '?'];").join("const SUITS = ['\\u{2660}', '\\u{2665}', '\\u{2666}', '\\u{2663}'];");

content = content.split("const SLOT_SYMBOLS = ['??', '??', '??', '??', '?', '7??', '??'];").join("const SLOT_SYMBOLS = ['\\u{1F352}', '\\u{1F34B}', '\\u{1F34A}', '\\u{1F349}', '\\u{2B50}', '7\\u{FE0F}\\u{20E3}', '\\u{1F48E}'];");

content = content.split('\u00D7').join('x');

fs.writeFileSync('C:\\Websites\\Crypto-Casino\\src\\services\\casino.js', content, 'utf8');
console.log('Done');