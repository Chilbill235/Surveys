const fs = require('fs');
const vm = require('node:vm');
const file = 'public/app.js';

const dead = new Set([
    'account-deposit-btn', 'account-withdraw-btn', 'account-menu-deposit', 'account-menu-withdraw',
    'money-emails-toggle', 'deposit-amount', 'deposit-max', 'user-balance', 'demo-balance',
    'account-demo-balance', 'withdraw-available', 'withdraw-method-options', 'deposit-coin-summary',
    'callback-warning', 'deposit-method-label', 'deposit-amount-hint'
]);

const lines = fs.readFileSync(file, 'utf8').split('\n');
const out = [];
let i = 0;
let removedBindings = 0;
let removedListeners = 0;

while (i < lines.length) {
    const line = lines[i];
    const m = line.match(/^\s*const (\w+) = document\.getElementById\('([^']+)'\);\s*$/);

    // A binding whose element does not exist. The binding is removed together with the statement
    // that uses it, or the next line would reference an undeclared name -- which is the whole
    // danger of removing a line that looks harmless on its own.
    if (m && dead.has(m[2])) {
        const name = m[1];
        removedBindings += 1;
        i += 1;
        // The guarded single-statement user: `if (name) name.textContent = ...;`
        while (i < lines.length && lines[i].trim().startsWith(`if (${name})`)) {
            i += 1;
        }
        // A short block: `if (name) { ... }` up to its closing brace, while the braces balance.
        if (i < lines.length && lines[i].includes(`if (${name})`) && lines[i].includes('{')) {
            let depth = 0;
            do {
                depth += (lines[i].match(/\{/g) || []).length;
                depth -= (lines[i].match(/\}/g) || []).length;
                i += 1;
            } while (i < lines.length && depth > 0);
        }
        continue;
    }

    // A standalone listener on an element that does not exist. Dropped whole, including the
    // `() => { ... }` body when it spans lines, so what is left is code that does something.
    const listener = line.match(/^\s*document\.getElementById\('([^']+)'\)\?\.addEventListener\('[^']*', \(\) => \{\s*$/);
    if (listener && dead.has(listener[1])) {
        let depth = 1;
        i += 1;
        while (i < lines.length && depth > 0) {
            depth += (lines[i].match(/\{/g) || []).length;
            depth -= (lines[i].match(/\}/g) || []).length;
            i += 1;
        }
        removedListeners += 1;
        continue;
    }

    // A one-line listener on a dead element.
    if (dead.has((line.match(/document\.getElementById\('([^']+)'\)\?\.addEventListener/) || [])[1])) {
        removedListeners += 1;
        i += 1;
        continue;
    }

    out.push(line);
    i += 1;
}

const result = out.join('\n');

try {
    new vm.Script(result, { filename: 'app.js' });
} catch (error) {
    console.error(`refusing to write: does not parse.\n${error.message}`);
    console.error('The file on disk is unchanged.');
    process.exit(1);
}

fs.writeFileSync(file, result);
console.log(`removed ${removedBindings} dead bindings and ${removedListeners} dead listeners; parses`);