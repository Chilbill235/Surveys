const fs = require('fs');

let content = fs.readFileSync('C:\\Websites\\Crypto-Casino\\public\\casino.js', 'utf8');

const gameIcons = [
    { search: "dice: { name: 'Dice', icon: '??'", replace: "dice: { name: 'Dice', icon: '\\u{1F3B2}'" },
    { search: "coinflip: { name: 'Coinflip', icon: '??'", replace: "coinflip: { name: 'Coinflip', icon: '\\u{1FA99}'" },
    { search: "limbo: { name: 'Limbo', icon: '??'", replace: "limbo: { name: 'Limbo', icon: '\\u{1F680}'" },
    { search: "crash: { name: 'Crash', icon: '??'", replace: "crash: { name: 'Crash', icon: '\\u{1F4C8}'" },
    { search: "plinko: { name: 'Plinko', icon: '??'", replace: "plinko: { name: 'Plinko', icon: '\\u{1F53B}'" },
    { search: "slots: { name: 'Slots', icon: '??'", replace: "slots: { name: 'Slots', icon: '\\u{1F3B0}'" },
    { search: "roulette: { name: 'Roulette', icon: '??'", replace: "roulette: { name: 'Roulette', icon: '\\u{1F3A1}'" },
    { search: "wheel: { name: 'Wheel', icon: '??'", replace: "wheel: { name: 'Wheel', icon: '\\u{1F3AF}'" },
    { search: "keno: { name: 'Keno', icon: '??'", replace: "keno: { name: 'Keno', icon: '\\u{1F522}'" },
    { search: "dragon_tiger: { name: 'Dragon Tiger', icon: '??'", replace: "dragon_tiger: { name: 'Dragon Tiger', icon: '\\u{1F409}'" },
    { search: "sic_bo: { name: 'Sic Bo', icon: '??'", replace: "sic_bo: { name: 'Sic Bo', icon: '\\u{1F3B2}'" },
    { search: "baccarat: { name: 'Baccarat', icon: '??'", replace: "baccarat: { name: 'Baccarat', icon: '\\u{1F0CF}'" },
    { search: "rps: { name: 'Rock Paper Scissors', icon: '??'", replace: "rps: { name: 'Rock Paper Scissors', icon: '\\u{2702}\\u{FE0F}'" },
];

for (const r of gameIcons) {
    content = content.split(r.search).join(r.replace);
}

const segReplacements = [
    { search: "{ value: 'heads', label: 'Heads', icon: '??' }", replace: "{ value: 'heads', label: 'Heads', icon: '\\u{1FA99}' }" },
    { search: "{ value: 'tails', label: 'Tails', icon: '??' }", replace: "{ value: 'tails', label: 'Tails', icon: '\\u{1FA99}' }" },
    { search: "{ value: 'dragon', label: 'Dragon', icon: '??' }", replace: "{ value: 'dragon', label: 'Dragon', icon: '\\u{1F432}' }" },
    { search: "{ value: 'tiger', label: 'Tiger', icon: '??' }", replace: "{ value: 'tiger', label: 'Tiger', icon: '\\u{1F42F}' }" },
    { search: "{ value: 'tie', label: 'Tie', icon: '??' }", replace: "{ value: 'tie', label: 'Tie', icon: '\\u{1F91D}' }" },
    { search: "{ value: 'big', label: 'Big 11-17', icon: '??' }", replace: "{ value: 'big', label: 'Big 11-17', icon: '\\u{1F53C}' }" },
    { search: "{ value: 'small', label: 'Small 4-10', icon: '??' }", replace: "{ value: 'small', label: 'Small 4-10', icon: '\\u{1F53D}' }" },
    { search: "{ value: 'any_triple', label: 'Any Triple', icon: '??' }", replace: "{ value: 'any_triple', label: 'Any Triple', icon: '\\u{1F3B2}' }" },
    { search: "{ value: 'player', label: 'Player', icon: '??' }", replace: "{ value: 'player', label: 'Player', icon: '\\u{1F535}' }" },
    { search: "{ value: 'banker', label: 'Banker', icon: '??' }", replace: "{ value: 'banker', label: 'Banker', icon: '\\u{1F534}' }" },
    { search: "{ value: 'rock', label: 'Rock', icon: '??' }", replace: "{ value: 'rock', label: 'Rock', icon: '\\u{1F44A}' }" },
    { search: "{ value: 'paper', label: 'Paper', icon: '??' }", replace: "{ value: 'paper', label: 'Paper', icon: '\\u{1F590}' }" },
    { search: "{ value: 'scissors', label: 'Scissors', icon: '??' }", replace: "{ value: 'scissors', label: 'Scissors', icon: '\\u{270C}\\u{FE0F}' }" },
];

for (const r of segReplacements) {
    content = content.split(r.search).join(r.replace);
}

content = content.split("SLOT_SYMS = ['??', '??', '??', '??', '?', '7??', '??']").join("SLOT_SYMS = ['\\u{1F352}', '\\u{1F34B}', '\\u{1F34A}', '\\u{1F349}', '\\u{2B50}', '7\\u{FE0F}\\u{20E3}', '\\u{1F48E}']");

content = content.split('\u2190').join('\\u{2190}');
content = content.split('\u203A').join('\\u{203A}');
content = content.split('\u2713').join('\\u{2713}');
content = content.split('\u00D7').join('\\u{00D7}');
content = content.split('\u2026').join('\\u{2026}');

content = content.split('\u2665').join('\\u{2665}');
content = content.split('\u2660').join('\\u{2660}');
content = content.split('\u2666').join('\\u{2666}');
content = content.split('\u2663').join('\\u{2663}');

fs.writeFileSync('C:\\Websites\\Crypto-Casino\\public\\casino.js', content, 'utf8');
console.log('Done');