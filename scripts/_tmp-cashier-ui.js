const fs = require('fs');
const puppeteer = require('puppeteer-core');

const CANDIDATES = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
];
const executablePath = CANDIDATES.find((p) => fs.existsSync(p));
const BASE = 'http://localhost:3001';

const paymentOptions = {
    cryptoCurrencies: ['btc', 'eth', 'ltc', 'bch', 'sol', 'doge', 'xrp', 'ada', 'avax', 'bnb', 'dot', 'pol', 'ton', 'trx', 'usdc', 'usdt'],
    minimums: {}, maximums: {}, cryptoAvailable: true, appMinimumUsd: 1, appMaximumUsd: 5000
};

const withdrawalOptions = {
    minimumUsd: 1, maximumUsd: 10000, minimums: {}, maximums: {}, fees: {},
    assets: [
        { code: 'BTC', label: 'Bitcoin', networks: [{ value: 'bitcoin', label: 'Bitcoin' }] },
        { code: 'ETH', label: 'Ethereum', networks: [{ value: 'ethereum', label: 'Ethereum (ERC-20)' }] },
        { code: 'LTC', label: 'Litecoin', networks: [{ value: 'litecoin', label: 'Litecoin' }] },
        { code: 'BCH', label: 'Bitcoin Cash', networks: [{ value: 'bitcoin-cash', label: 'Bitcoin Cash' }] },
        { code: 'SOL', label: 'Solana', networks: [{ value: 'solana', label: 'Solana' }] },
        { code: 'DOGE', label: 'Dogecoin', networks: [{ value: 'dogecoin', label: 'Dogecoin' }] },
        { code: 'XRP', label: 'XRP', networks: [{ value: 'ripple', label: 'XRP Ledger' }] },
        {
            code: 'USDT', label: 'Tether', networks: [
                { value: 'ethereum', label: 'Ethereum (ERC-20)' },
                { value: 'tron', label: 'TRON (TRC-20)' },
                { value: 'polygon', label: 'Polygon' },
                { value: 'bsc', label: 'BNB Smart Chain (BEP-20)' }
            ]
        },
        {
            code: 'USDC', label: 'USD Coin', networks: [
                { value: 'ethereum', label: 'Ethereum (ERC-20)' },
                { value: 'polygon', label: 'Polygon' },
                { value: 'bsc', label: 'BNB Smart Chain (BEP-20)' }
            ]
        }
    ]
};

async function inspect(width, height) {
    const browser = await puppeteer.launch({
        executablePath,
        headless: 'new',
        args: ['--no-sandbox', '--disable-dev-shm-usage']
    });
    const page = await browser.newPage();
    await page.setViewport({ width, height, deviceScaleFactor: 1 });
    await page.setRequestInterception(true);
    page.on('request', (request) => {
        const url = request.url();
        if (url.includes('/api/user/payment-options')) {
            request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(paymentOptions) });
        } else if (url.includes('/api/user/withdrawal-options')) {
            request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(withdrawalOptions) });
        } else if (url.includes('/api/user/deposits/addresses')) {
            request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ addresses: [] }) });
        } else if (url.includes('/api/')) {
            request.respond({ status: 200, contentType: 'application/json', body: '{}' });
        } else {
            request.continue();
        }
    });

    const errors = [];
    page.on('pageerror', (error) => errors.push(String(error.message)));
    page.on('console', (message) => {
        if (message.type() === 'error' && !/Failed to load resource|401|Unauthorized/i.test(message.text())) {
            errors.push(message.text());
        }
    });

    await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
    await page.evaluate(() => sessionStorage.setItem('offerNetworkSessionToken', 'test.token.not-verified-but-jwt-shaped'));
    await page.goto(`${BASE}/offers`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => typeof window.openCashier === 'function', { timeout: 8000 });
    await page.evaluate(() => window.openCashier('deposit'));
    await page.waitForFunction(() => {
        const select = document.getElementById('cashier-deposit-currency');
        return select && Array.isArray(select.options) && select.options.length > 0;
    }, { timeout: 8000 });
    await new Promise((resolve) => setTimeout(resolve, 250));

    const triggerState = await page.evaluate(() => {
        const select = document.getElementById('cashier-deposit-currency');
        const trigger = select.shadowRoot.querySelector('.ds-trigger');
        const rect = trigger.getBoundingClientRect();
        const icon = trigger.querySelector('.ds-trigger-icon img');
        return {
            label: trigger.querySelector('.ds-trigger-label').textContent,
            sub: trigger.querySelector('.ds-trigger-sub').textContent,
            height: Math.round(rect.height),
            width: Math.round(rect.width),
            options: select.options.length,
            icon: icon ? { src: icon.getAttribute('src'), loaded: icon.complete && icon.naturalWidth > 0 } : null
        };
    });

    await page.evaluate(() => {
        document.getElementById('cashier-deposit-currency').shadowRoot.querySelector('.ds-trigger').click();
    });
    await new Promise((resolve) => setTimeout(resolve, 300));

    const openState = await page.evaluate(() => {
        const select = document.getElementById('cashier-deposit-currency');
        const popover = select.shadowRoot.querySelector('.ds-popover');
        const trigger = select.shadowRoot.querySelector('.ds-trigger');
        const triggerRect = trigger.getBoundingClientRect();
        const chain = [];
        let node = select;
        while (node && node !== document.documentElement) {
            const style = getComputedStyle(node);
            chain.push({
                tag: node.tagName.toLowerCase(),
                id: node.id || '',
                cls: typeof node.className === 'string' ? node.className : '',
                position: style.position,
                transform: style.transform,
                filter: style.filter,
                perspective: style.perspective,
                contain: style.contain,
                willChange: style.willChange,
                overflow: style.overflow
            });
            node = node.parentElement;
        }
        const beforeManual = { top: popover.style.top, height: popover.offsetHeight, maxHeight: popover.style.maxHeight, up: popover.classList.contains('is-up') };
        select.position();
        const rect = popover.getBoundingClientRect();
        const afterManual = { top: popover.style.top, height: popover.offsetHeight, up: popover.classList.contains('is-up') };
        const list = select.shadowRoot.querySelector('.ds-listbox');
        const images = [...select.shadowRoot.querySelectorAll('.ds-option-icon img, .ds-icon img')];
        const options = [...select.shadowRoot.querySelectorAll('.ds-option')].map((row) => ({
            label: row.querySelector('.ds-option-label')?.textContent,
            sub: row.querySelector('.ds-option-sub')?.textContent || '',
            badge: row.querySelector('.ds-option-badge')?.textContent || '',
            img: row.querySelector('img')?.getAttribute('src') || null
        }));
        return {
            chain,
            scrollY: window.scrollY,
            trigger: { top: Math.round(triggerRect.top), bottom: Math.round(triggerRect.bottom), height: Math.round(triggerRect.height) },
            beforeManual,
            afterManual,
            popover: { top: Math.round(rect.top), left: Math.round(rect.left), width: Math.round(rect.width), height: Math.round(rect.height) },
            viewport: { width: window.innerWidth, height: window.innerHeight },
            searchVisible: !select.shadowRoot.querySelector('.ds-search-wrap').hidden,
            count: select.shadowRoot.querySelector('.ds-count').textContent,
            listScroll: { scrollHeight: list.scrollHeight, clientHeight: list.clientHeight },
            images: images.map((img) => ({ src: img.getAttribute('src'), loaded: img.complete && img.naturalWidth > 0 })),
            options: options.slice(0, 4),
            outside: rect.top < 0 || rect.left < 0 || rect.right > window.innerWidth || rect.bottom > window.innerHeight
        };
    });

    // Choose Tether and inspect the network picker, which is the multi-chain case.
    await page.evaluate(() => {
        const select = document.getElementById('cashier-deposit-currency');
        select.shadowRoot.querySelector('.ds-option[data-value="USDT"]').click();
    });
    await new Promise((resolve) => setTimeout(resolve, 350));
    const networkState = await page.evaluate(() => {
        const currency = document.getElementById('cashier-deposit-currency');
        const network = document.getElementById('cashier-deposit-network');
        const trigger = network.shadowRoot.querySelector('.ds-trigger');
        return {
            currencyLabel: currency.shadowRoot.querySelector('.ds-trigger-label').textContent,
            currencySub: currency.shadowRoot.querySelector('.ds-trigger-sub').textContent,
            networkDisabled: trigger.disabled,
            networkPlaceholder: trigger.querySelector('.ds-trigger-label').textContent,
            networkOptions: network.options.map((option) => ({ label: option.label, description: option.description, badge: option.badge, icon: option.icon }))
        };
    });

    await page.evaluate(() => {
        document.getElementById('cashier-deposit-network').shadowRoot.querySelector('.ds-trigger').click();
    });
    await new Promise((resolve) => setTimeout(resolve, 250));
    const networkOpen = await page.evaluate(() => {
        const network = document.getElementById('cashier-deposit-network');
        const popover = network.shadowRoot.querySelector('.ds-popover');
        const rect = popover.getBoundingClientRect();
        return {
            popover: { top: Math.round(rect.top), left: Math.round(rect.left), width: Math.round(rect.width), height: Math.round(rect.height) },
            options: [...network.shadowRoot.querySelectorAll('.ds-option')].map((row) => ({
                label: row.querySelector('.ds-option-label')?.textContent,
                sub: row.querySelector('.ds-option-sub')?.textContent || '',
                badge: row.querySelector('.ds-option-badge')?.textContent || '',
                img: row.querySelector('img')?.getAttribute('src') || null
            })),
            searchVisible: !network.shadowRoot.querySelector('.ds-search-wrap').hidden
        };
    });

    await page.screenshot({ path: `scripts/_tmp-cashier-${width}.png`, fullPage: false });
    await browser.close();
    return { width, triggerState, openState, networkState, networkOpen, errors };
}

(async () => {
    const results = [];
    for (const [width, height] of [[1280, 900], [768, 900], [390, 844]]) {
        results.push(await inspect(width, height));
    }
    console.log(JSON.stringify(results, null, 2));
})().catch((error) => { console.error(error); process.exit(1); });
