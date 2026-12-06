/**
 * Runs the client scripts the way a browser does: evaluates them from first line to last.
 *
 * The other four checks read the source. None of them execute it, so a file can pass every one of
 * them and still be dead on arrival. That is not hypothetical: a stray bare `async` left by an edit
 * parses cleanly, throws `ReferenceError: async is not defined` partway through the file, and
 * every declaration after that point silently never happens. The next thing to touch one reports
 * it as being read "before initialization", which names a line that is perfectly fine and sends
 * whoever is debugging to the wrong place in a 8,000-line file.
 *
 * So each script is executed, not read. A stub DOM is enough, because what is being checked is
 * that evaluating the file top to bottom does not throw -- not that it behaves correctly, which is
 * what the tests are for.
 */
const fs = require('fs');
const path = require('path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const SCRIPTS = ['app.js', 'contact.js', 'passkeys.js', 'account-passkeys.js', 'currency-select.js', 'sounds.js'];

/**
 * The smallest surface that lets a top level run.
 *
 * Deliberately not a DOM implementation. This asks "does evaluating this file throw", and a stub
 * that silently accepted every call would hide exactly that. Anything a real browser supplies is
 * here; anything beyond it is a bug worth hearing about.
 */
function makeSandbox(pageName) {
    const element = {
        style: {},
        dataset: {},
        classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
        attributes: {},
        children: [],
        append() {}, prepend() {}, remove() {}, replaceChildren() {},
        setAttribute() {}, getAttribute() { return null; }, removeAttribute() {},
        hasAttribute() { return false; },
        addEventListener() {}, removeEventListener() {},
        querySelector() { return null; }, querySelectorAll() { return []; },
        closest() { return null; }, focus() {}, scrollIntoView() {},
        getBoundingClientRect() { return { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 }; },
        offsetWidth: 0, offsetHeight: 0, scrollTop: 0, hidden: false, open: false,
        value: '', textContent: '', innerHTML: '', href: '', type: 'button', disabled: false,
        showModal() {}, close() {}, appendChild() {}, insertBefore() {},
        cloneNode() { return element; },
        shadowRoot: null, checked: false, files: []
    };
    // An index built from the real page, rather than a document that answers null to everything.
    //
    // The empty stub made this check blind to the exact failure it was added for. A page whose
    // element lookup returned null reached the next line, called `.addEventListener` on it, and
    // threw -- and the stub answered null to *every* lookup, so the function under test took its
    // "nothing on this page, leave it alone" path and never got near the line that was broken.
    // A stub that is uniformly empty tests nothing but the first three statements.
    const page = fs.readFileSync(path.join(ROOT, 'public', pageName), 'utf8');

    // Handlers registered for DOMContentLoaded, fired once the file has finished evaluating.
    // Everything that wires the page up happens there, so without firing it this check only
    // ever sees the declarations -- which is why it passed while the account page threw on load.
    const readyHandlers = [];

    /** Every id and `data-` hook the page declares, so lookups can find something real. */
    const nodes = new Map();
    for (const match of page.matchAll(/\sid="([^"]+)"/g)) {
        nodes.set(match[1], { tag: 'div', id: match[1] });
    }
    for (const match of page.matchAll(/\s(data-[a-z-]+)="([^"]*)"/g)) {
        nodes.set(`${match[1]}=${match[2]}`, { tag: 'div', dataset: { [match[1].replace(/^data-/, '')]: match[2] } });
    }
    // Class selectors the scripts use to find structural containers.
    for (const match of page.matchAll(/class="([^"]+)"/g)) {
        for (const name of match[1].split(/\s+/)) {
            if (!name) continue;
            nodes.set(`.${name}`, { tag: 'div', className: name });
        }
    }
    // Roles the scripts navigate by.
    for (const match of page.matchAll(/role="([^"]+)"/g)) {
        nodes.set(`[role=${match[1]}]`, { tag: 'div', role: match[1] });
    }
    // Everything is handed out wrapped, so a node reached by `querySelectorAll` has the same
    // methods as one reached by `getElementById`. Handing back the bare record instead was its
    // own source of false failures -- `tabs.removeAttribute` on a node that came from the index
    // rather than from a wrapper -- and the two call sites below want the same thing.
    const allSelectors = [...nodes.keys()];
    const wrap = (extra = {}) => ({
        ...element,
        ...extra,
        querySelector: (s) => bySelector(s),
        querySelectorAll: (s) => (allSelectors.includes(s) ? [bySelector(s)].filter(Boolean) : []),
        closest: () => null
    });
    const bySelector = (selector) => {
        const record = nodes.get(selector) || nodes.get((/#([\w-]+)/.exec(selector) || [])[1]);
        return record ? wrap(record) : null;
    };

    const document = {
        getElementById: (id) => (nodes.has(id) ? wrap(nodes.get(id)) : null),
        querySelector: (selector) => bySelector(selector),
        querySelectorAll: (selector) => (allSelectors.includes(selector) ? [bySelector(selector)].filter(Boolean) : []),
        createElement: () => wrap({ dataset: {}, style: {}, classList: element.classList }),
        // `createElementNS` is what builds every SVG node, and the avatar and the icon set are
        // both built with it. It is a browser global like `createElement`, so leaving it out
        // made this check throw on a line that is fine in every browser.
        createElementNS: () => wrap({ dataset: {}, style: {}, classList: element.classList }),
        createDocumentFragment: () => wrap({}),
        createTextNode: () => wrap({}),
        addEventListener(type, fn) {
            if (type === 'DOMContentLoaded') readyHandlers.push(fn);
        },
        removeEventListener() {},
        __ready: () => readyHandlers,
        head: wrap({}),
        documentElement: wrap({}),
        visibilityState: 'visible',
        hidden: false
    };
    document.body = { ...element, appendChild() {}, prepend() {}, classList: element.classList, style: {} };
    document.defaultView = null;

    const store = new Map();
    const storage = {
        getItem: (k) => (store.has(k) ? store.get(k) : null),
        setItem: (k, v) => store.set(k, String(v)),
        removeItem: (k) => store.delete(k),
        clear: () => store.clear(),
        key: () => null,
        get length() { return store.size; }
    };

    const sandbox = {
        console, setTimeout, clearTimeout, queueMicrotask,
        setInterval: () => 0, clearInterval() {},
        URLSearchParams, URL, Intl, Date, Math, JSON, Number, String, Boolean, Array, Object,
        Promise, Error, RegExp, Map, Set, Symbol, parseInt, parseFloat, isNaN, isFinite,
        structuredClone: (v) => JSON.parse(JSON.stringify(v)),
        fetch: async () => ({ ok: false, status: 0, json: async () => ({}), text: async () => '' }),
        CustomEvent: class { constructor(type, init) { this.type = type; Object.assign(this, init); } },
        Event: class { constructor(type) { this.type = type; } },
        localStorage: storage, sessionStorage: storage,
        document,
        location: {
            href: 'http://localhost/', pathname: '/', search: '', hash: '',
            origin: 'http://localhost', host: 'localhost', protocol: 'https:',
            assign() {}, replace() {}, reload() {}
        },
        history: { pushState() {}, replaceState() {}, back() {}, length: 1 },
        navigator: { userAgent: 'node', language: 'en', languages: ['en'], clipboard: { writeText: async () => {} } },
        requestAnimationFrame: () => 0,
        cancelAnimationFrame() {},
        getComputedStyle: () => ({ getPropertyValue: () => '' }),
        matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
        CSS: { escape: (s) => String(s), supports: () => false },
        FormData: class { constructor() { this.entries = []; } append(k, v) { this.entries.push([k, v]); } },
        IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
        MutationObserver: class { observe() {} disconnect() {} takeRecords() { return []; } },
        ResizeObserver: class { observe() {} disconnect() {} },
        performance: { now: () => 0, mark() {}, measure() {} },
        addEventListener() {}, removeEventListener() {}, dispatchEvent() { return true; },
        crypto: { randomUUID: () => '00000000-0000-4000-8000-000000000000', getRandomValues: (a) => a },
        TextEncoder, TextDecoder, URLSearchParams, AbortController: class { constructor() { this.signal = {}; } abort() {} },
        Image: class {}, Audio: class { play() {} },
        Notification: class { static permissionGranted = false; requestPermission() { return Promise.resolve('denied'); } }
    };
    sandbox.window = sandbox;
    sandbox.self = sandbox;
    sandbox.globalThis = sandbox;
    sandbox.window.document = document;
    sandbox.document.documentElement = document.documentElement;
    sandbox.top = sandbox;
    sandbox.parent = sandbox;
    return { sandbox, element, document };
}

const problems = [];

let shared = null;

for (const name of SCRIPTS) {
    const file = path.join(ROOT, 'public', name);
    if (!fs.existsSync(file)) {
        problems.push(`${name}: not found`);
        continue;
    }
    const source = fs.readFileSync(file, 'utf8');
    // Every script is loaded once, into one context, in page order -- which is what a browser
    // does with a page full of script tags. `app.js` carries the widest set of elements the others
    // reach for (the header cluster, the wallet dialogs, the tab strip), so a script that only
    // works against an empty document is one that has never been run against a page.
    //
    // One shared context, and each file after the first loaded into it rather than alongside it.
    // A browser gives every script tag the same global scope, so `history.js` can call
    // `getSessionToken` from `app.js`; evaluating each file in its own context made that look
    // like a missing function when it is an ordering fact, and it hid every bug that only
    // appears once both are loaded.
    if (!shared) {
        shared = makeSandbox('account.html');
        vm.createContext(shared.sandbox);
    }
    const { sandbox } = shared;
    try {
        vm.runInContext(source, sandbox, { filename: name, timeout: 20000 });
        // A script that threw stops executing, so nothing after it is wired. Recorded rather than
        // thrown, so one bad file does not hide the six that load after it.
        if (!problems.length) {
            // Fire DOMContentLoaded, because every script has now been loaded -- which is when a
            // browser gets here. Skipping it is what let this check pass while the account page
            // threw on load: the wiring lives in these handlers, so without them only the
            // declarations were ever reached.
            const doc = sandbox.document;
            for (const handler of doc.__ready()) handler.call(doc, { type: 'DOMContentLoaded' });
        }
        console.log(`  ok    ${name}`);
    } catch (error) {
        const stack = String(error.stack || '');
        const at = new RegExp(`${name.replace('.', '\\.')}:(\\d+)`).exec(stack);
        let where = error.message;
        if (at) {
            const line = Number(at[1]);
            const lines = source.split(/\r?\n/);
            where = `${error.message}\n         at ${name}:${line}\n           ${lines[line - 1]}`;
        }
        problems.push(`${name}: ${where}`);
        console.log(`  FAIL  ${name}`);
    }
}

if (problems.length) {
    console.error(`\n${problems.length} script(s) threw while running:`);
    for (const problem of problems) console.error(`\n  ${problem}`);
    console.error('\nA script that throws partway through stops executing at that point, so every');
    console.error('declaration after it silently never happens. The next thing to touch one');
    console.error('reports it as read "before initialization", which names a line that is fine.');
    process.exit(1);
}

console.log(`\nRUNTIME CHECKS PASSED (${SCRIPTS.length} scripts executed)`);