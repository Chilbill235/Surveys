const fs = require('fs');
const puppeteer = require('puppeteer-core');

const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const BASE = 'http://localhost:3101';
const TOKEN = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl';
const DEPOSIT_ADDRESS = '0x742d35Cc6634C0532925a3b844Bc454e4438f44e';
const WALLET_ADDRESS = '0x1111111111111111111111111111111111111111';

const settings = {
    preferences: { privacyShowBets: true, privacyShowStats: true },
    twoFactor: { enabled: false, available: true },
    linkedAccounts: [],
    blockedUsers: [],
    oauthProviders: { google: true, x: true }
};

(async () => {
    const browser = await puppeteer.launch({
        executablePath: CHROME,
        headless: 'new',
        args: ['--no-sandbox', '--disable-dev-shm-usage']
    });
    const page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 1000, deviceScaleFactor: 1 });
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });

    await page.evaluateOnNewDocument((token, walletAddress) => {
        try { sessionStorage.setItem('hoodbitsCasinoSession', token); } catch { /* ignore */ }
        window.__walletCalls = [];
        window.__txParams = null;
        window.ethereum = {
            on() {},
            removeListener() {},
            async request(payload) {
                const method = payload.method;
                window.__walletCalls.push(method);
                if (method === 'eth_requestAccounts' || method === 'eth_accounts') return [walletAddress];
                if (method === 'eth_chainId') return '0x1';
                if (method === 'wallet_switchEthereumChain' || method === 'wallet_addEthereumChain') return null;
                if (method === 'eth_getBalance') return '0xde0b6b3a7640000';
                if (method === 'eth_call') return '0x5f5e100';
                if (method === 'eth_estimateGas') return '0x5208';
                if (method === 'eth_gasPrice') return '0x3b9aca00';
                if (method === 'eth_sendTransaction') {
                    window.__txParams = payload.params[0];
                    return '0xabc1230000000000000000000000000000000000000000000000000000000000';
                }
                throw new Error('Unexpected wallet method ' + method);
            }
        };
    }, TOKEN, WALLET_ADDRESS);

    const oauthStarts = [];
    await page.setRequestInterception(true);
    page.on('request', (request) => {
        const url = request.url();
        if (url === BASE + '/account' || url === BASE + '/account/settings') {
            const html = fs.readFileSync('public/account.html', 'utf8')
                .replace(/<script src="\/session-gate\.js"[^>]*><\/script>/g, '');
            return request.respond({ status: 200, contentType: 'text/html', headers: { 'Cache-Control': 'no-store' }, body: html });
        }
        if (url.includes('/account-settings/oauth/') && url.includes('/start')) {
            oauthStarts.push({ url, body: request.postData() });
            return request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ url: '#' }) });
        }
        if (url.includes('/api/user/account-settings')) {
            return request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(settings) });
        }
        if (url.includes('/api/user/account-status')) {
            return request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ accountStatus: 'active' }) });
        }
        if (url.includes('/api/user/payment-options')) {
            return request.respond({
                status: 200,
                contentType: 'application/json',
                body: JSON.stringify({
                    cryptoCurrencies: ['eth', 'usdc'],
                    assets: [
                        { code: 'ETH', networks: [{ value: 'ethereum', label: 'Ethereum' }] },
                        { code: 'USDC', networks: [{ value: 'ethereum', label: 'Ethereum (ERC-20)' }] }
                    ],
                    minimums: { eth: 2, usdc: 2 },
                    maximums: { eth: 5000, usdc: 5000 },
                    appMinimumUsd: 1,
                    appMaximumUsd: 5000,
                    cryptoAvailable: true,
                    callbacksReachable: true
                })
            });
        }
        if (url.includes('/api/user/deposits/addresses')) {
            return request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ addresses: [] }) });
        }
        if (url.includes('/api/user/deposits') && request.method() === 'POST') {
            const payload = JSON.parse(request.postData() || '{}');
            return request.respond({
                status: 200,
                contentType: 'application/json',
                body: JSON.stringify({
                    payAddress: DEPOSIT_ADDRESS,
                    assetCode: String(payload.currency || 'eth').toUpperCase(),
                    network: 'Ethereum',
                    permanent: true,
                    qrCodeSvg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10" fill="#fff"/></svg>'
                })
            });
        }
        if (url.includes('/api/user/deposit-estimate')) {
            const currency = new URL(url).searchParams.get('currency');
            return request.respond({
                status: 200,
                contentType: 'application/json',
                body: JSON.stringify({ currency, oneUsdInCrypto: currency === 'usdc' ? 1 : 0.0005, networkMinUsd: 2, minDepositUsd: 1 })
            });
        }
        if (url.includes('/api/user/balance')) {
            return request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ balance: '250.00', demoBalance: '0.00', coins: [] }) });
        }
        if (url.includes('/api/')) {
            return request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ items: [], data: [], balance: '250.00', demoBalance: '0.00' }) });
        }
        return request.continue();
    });

    await page.goto(BASE + '/account/settings', { waitUntil: 'networkidle2' });
    await page.waitForFunction(() => document.querySelectorAll('.st-card').length === 4, { timeout: 15000 });

    // 1. Google/X now open a centred confirmation first, and do not start OAuth until Continue.
    await page.click('[data-oauth="google"]');
    await page.waitForFunction(() => document.getElementById('link-confirm-dialog')?.open === true, { timeout: 4000 });
    const confirmBefore = await page.evaluate(() => {
        const dialog = document.getElementById('link-confirm-dialog');
        const rect = dialog.getBoundingClientRect();
        return {
            title: document.getElementById('link-confirm-title')?.textContent,
            copy: document.getElementById('link-confirm-copy')?.textContent,
            centered: Math.abs((rect.left + rect.width / 2) - window.innerWidth / 2) < 3,
            oauthStarts: window.__walletCalls.length
        };
    });
    if (oauthStarts.length !== 0) throw new Error('OAuth started before confirmation');
    await page.screenshot({ path: '_shots/link-confirm-desktop.png' });
    await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 1 });
    await new Promise((resolve) => setTimeout(resolve, 250));
    const mobileDialog = await page.evaluate(() => {
        const style = getComputedStyle(document.getElementById('link-confirm-dialog'));
        return { inset: style.inset, width: style.width, margin: style.margin, radius: style.borderRadius, media: matchMedia('(max-width: 720px)').matches };
    });
    await page.screenshot({ path: '_shots/link-confirm-mobile.png' });
    await page.setViewport({ width: 1440, height: 1000, deviceScaleFactor: 1 });
    await new Promise((resolve) => setTimeout(resolve, 150));
    await page.click('#link-confirm-continue');
    await page.waitForFunction(() => document.getElementById('link-confirm-dialog')?.open === false, { timeout: 4000 });
    await new Promise((resolve) => setTimeout(resolve, 200));
    if (oauthStarts.length !== 1) throw new Error('OAuth did not start after confirmation');
    await page.evaluate(() => { window.history.replaceState({}, '', '/account/settings'); });

    // 2. Open the cashier and switch to wallet payments.
    await page.evaluate(() => openCashier('deposit'));
    await page.waitForFunction(() => document.querySelector('[data-deposit-method="wallet"]') && !document.querySelector('[data-deposit-method="wallet"]').disabled, { timeout: 10000 });
    await page.click('[data-deposit-method="wallet"]');
    const panel = await page.evaluate(() => {
        const el = document.getElementById('cashier-wallet-panel');
        return {
            visible: Boolean(el && !el.hidden),
            chain: document.getElementById('cashier-wallet-chain')?.textContent,
            lead: document.getElementById('cashier-wallet-lead')?.textContent
        };
    });
    if (!panel.visible) throw new Error('Wallet panel did not open');
    const alreadyConnected = await page.evaluate(() => !document.getElementById('cashier-wallet-connected')?.hidden);
    if (!alreadyConnected) await page.click('#cashier-wallet-connect');
    await page.waitForFunction(() => document.getElementById('cashier-wallet-connected') && !document.getElementById('cashier-wallet-connected').hidden, { timeout: 6000 });
    const connected = await page.evaluate(() => ({
        address: document.getElementById('cashier-wallet-address')?.textContent,
        balance: document.getElementById('cashier-wallet-balance')?.textContent
    }));

    await page.type('#cashier-wallet-usd', '10');
    await page.waitForFunction(() => {
        const text = document.getElementById('cashier-wallet-quote')?.textContent || '';
        return text.includes('0.00500000') && !document.getElementById('cashier-wallet-send')?.disabled;
    }, { timeout: 6000 });
    const quote = await page.evaluate(() => document.getElementById('cashier-wallet-quote')?.textContent.replace(/\s+/g, ' ').trim());
    await page.screenshot({ path: '_shots/wallet-deposit-desktop.png' });

    await page.click('#cashier-wallet-send');
    await page.waitForFunction(() => document.getElementById('cashier-wallet-fee') && !document.getElementById('cashier-wallet-fee').hidden
        && document.getElementById('cashier-wallet-send')?.textContent === 'Confirm in wallet', { timeout: 6000 });
    const nativeFee = await page.evaluate(() => document.getElementById('cashier-wallet-fee-value')?.textContent);
    await page.screenshot({ path: '_shots/wallet-fee-desktop.png' });
    const earlyTx = await page.evaluate(() => window.__txParams);
    if (earlyTx) throw new Error('Fee review must not sign the transaction');
    await page.click('#cashier-wallet-send');
    await page.waitForFunction(() => window.__txParams !== null, { timeout: 6000 });
    const tx = await page.evaluate(() => window.__txParams);
    const status = await page.evaluate(() => document.getElementById('cashier-wallet-status')?.textContent.replace(/\s+/g, ' ').trim());
    if (tx.to.toLowerCase() !== DEPOSIT_ADDRESS.toLowerCase()) throw new Error('Transaction did not target the deposit address');
    if (tx.value !== '0x11c37937e08000') throw new Error('Unexpected native value: ' + tx.value);
    if (!status.includes('Deposit sent')) throw new Error('Success status missing');

    // 3. ERC-20 path: switch to USDC and verify a transfer() call, not a native send.
    await page.evaluate(() => {
        const select = document.getElementById('cashier-deposit-currency');
        select.value = 'USDC';
        select.dispatchEvent(new CustomEvent('change', { detail: { value: 'USDC' } }));
        window.__txParams = null;
    });
    await page.waitForFunction(() => document.getElementById('cashier-wallet-chain')?.textContent === 'Ethereum'
        && document.getElementById('cashier-wallet-balance')?.textContent.includes('USDC'), { timeout: 8000 });
    await page.evaluate(() => {
        const input = document.getElementById('cashier-wallet-usd');
        input.value = '10';
        input.dispatchEvent(new Event('input'));
    });
    await page.waitForFunction(() => (document.getElementById('cashier-wallet-quote')?.textContent || '').includes('10.000000 USDC')
        && !document.getElementById('cashier-wallet-send')?.disabled, { timeout: 6000 });
    await page.click('#cashier-wallet-send');
    await page.waitForFunction(() => document.getElementById('cashier-wallet-send')?.textContent === 'Confirm in wallet', { timeout: 6000 });
    const tokenFee = await page.evaluate(() => document.getElementById('cashier-wallet-fee-value')?.textContent);
    await page.click('#cashier-wallet-send');
    await page.waitForFunction(() => window.__txParams !== null, { timeout: 6000 });
    const tokenTx = await page.evaluate(() => window.__txParams);
    const expectedData = '0xa9059cbb' + DEPOSIT_ADDRESS.replace(/^0x/, '').padStart(64, '0') + (10000000).toString(16).padStart(64, '0');
    if (tokenTx.to.toLowerCase() !== '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48') throw new Error('USDC transfer targeted the wrong token');
    if (tokenTx.data !== expectedData) throw new Error('USDC transfer data was wrong: ' + tokenTx.data);
    if (tokenTx.value !== '0x0') throw new Error('USDC transfer carried native value');

    await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 1 });
    await new Promise((resolve) => setTimeout(resolve, 300));
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    await page.screenshot({ path: '_shots/wallet-deposit-mobile.png' });
    await page.evaluate(() => document.getElementById('cashier-wallet-panel')?.scrollIntoView({ block: 'center' }));
    await new Promise((resolve) => setTimeout(resolve, 200));
    const walletPanel = await page.$('#cashier-wallet-panel');
    if (walletPanel) await walletPanel.screenshot({ path: '_shots/wallet-panel-mobile.png' });
    await page.evaluate(() => setWalletDepositMethod('address'));
    const addressMode = await page.evaluate(() => ({
        walletHidden: document.getElementById('cashier-wallet-panel')?.hidden,
        qrHidden: document.getElementById('cashier-deposit-qr')?.hidden,
        addressHidden: document.getElementById('cashier-deposit-address-section')?.hidden,
        address: document.getElementById('cashier-deposit-address')?.textContent
    }));
    if (!addressMode.walletHidden || addressMode.qrHidden || addressMode.addressHidden) throw new Error('Address mode did not restore');

    // 4. Withdrawal address shortcut, only for EVM networks.
    await page.evaluate(() => switchCashierTab('withdraw'));
    await page.evaluate(() => {
        cashierWithdrawState.asset = 'ETH';
        cashierWithdrawState.network = 'ethereum';
        syncWithdrawalWalletShortcut();
        updateCashierWithdrawFields();
    });
    const shortcutVisible = await page.evaluate(() => !document.getElementById('cashier-withdraw-use-wallet')?.hidden);
    if (!shortcutVisible) throw new Error('Withdrawal wallet shortcut did not appear');
    await page.click('#cashier-withdraw-use-wallet');
    await page.waitForFunction(() => (document.getElementById('cashier-withdraw-address')?.value || '').toLowerCase() === '0x1111111111111111111111111111111111111111', { timeout: 4000 });
    const withdrawalAddress = await page.evaluate(() => document.getElementById('cashier-withdraw-address')?.value);
    await page.screenshot({ path: '_shots/withdraw-wallet-shortcut.png' });
    await page.evaluate(() => {
        cashierWithdrawState.network = 'bitcoin';
        syncWithdrawalWalletShortcut();
    });
    const shortcutHiddenOnBtc = await page.evaluate(() => document.getElementById('cashier-withdraw-use-wallet')?.hidden);
    if (!shortcutHiddenOnBtc) throw new Error('Withdrawal wallet shortcut should hide on non-EVM networks');

    // 5. No-provider state: install links replace the connect button.
    await page.evaluate(() => {
        window.ethereum = undefined;
        cashierWalletState.address = '';
        syncWalletDepositUi();
    });
    const noWallet = await page.evaluate(() => ({
        installVisible: !document.getElementById('cashier-wallet-install')?.hidden,
        links: document.querySelectorAll('.cashier-wallet-install-link').length,
        connectHidden: document.getElementById('cashier-wallet-connect')?.hidden
    }));
    if (!noWallet.installVisible || noWallet.links !== 3 || !noWallet.connectHidden) throw new Error('No-wallet fallback missing');
    await page.evaluate(() => { switchCashierTab('deposit'); setWalletDepositMethod('wallet'); });
    await new Promise((resolve) => setTimeout(resolve, 150));
    const installPanel = await page.$('#cashier-wallet-panel');
    if (installPanel) await installPanel.screenshot({ path: '_shots/wallet-install-mobile.png' });

    console.log(JSON.stringify({
        confirmBefore,
        mobileDialog,
        oauthStarts: oauthStarts.map((entry) => entry.url),
        panel,
        connected,
        quote,
        tx,
        nativeFee,
        status,
        tokenTx,
        tokenFee,
        addressMode,
        withdrawalAddress,
        noWallet,
        overflow,
        walletCalls: await page.evaluate(() => window.__walletCalls),
        errors
    }, null, 2));

    await browser.close();
    if (errors.length) process.exitCode = 1;
})().catch((error) => {
    console.error(error);
    process.exit(1);
});
