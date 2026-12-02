// Crypto Icons - Dynamic icon resolver for crypto currencies and networks
// Provides SVG icons for all supported currencies with deterministic fallback

// SVG icons for major cryptocurrencies (inline, no external dependencies)
const CRYPTO_ICONS = {
    BTC: '<svg viewBox="0 0 128 128" xmlns="http://www.w3.org/2000/svg"><path fill="#F7931A" d="M64 128C28.7 128 0 99.3 0 64S28.7 0 64 0s64 28.7 64 64-28.7 64-64 64zm-2.7-91.1c-.9 0-1.7.5-2.1 1.3L29.9 59c-1.1.9-1.8 2.2-1.8 3.6 0 2.4 1.4 4.5 3.5 5.2 2.5.8 4.7-1.1 5.6-3.4l2.3-4.6h30.2c2.8 0 5.2-1.6 6.1-4.1l.7-2.3c.4-1.5-.2-3.1-1.4-4.2-1.4-1.3-3.4-2.1-5.8-2.1-2.1 0-4.1.6-5.5 1.8L53 62.2c-.7.5-1.4.8-2.3.8zm0 31c-.9 0-1.7-.5-2.1-1.3l-15-30.9c-.4-.9-.6-1.9-.6-3.1 0-2.4 1.4-4.5 3.5-5.2 2.5-.8 4.7 1.1 5.6 3.4l2.3 4.6h30.2c2.8 0 5.2 1.6 6.1 4.1l.7 2.3c.4 1.5-.2 3.1-1.4 4.2-1.4 1.3-3.4 2.1-5.8 2.1-2.1 0-4.1-.6-5.5-1.8L53 97.9c-.7-.5-1.4-.8-2.3-.8z"/></svg>',
    ETH: '<svg viewBox="0 0 128 128" xmlns="http://www.w3.org/2000/svg"><path fill="#627EEA" d="M64 128C28.7 128 0 99.3 0 64S28.7 0 64 0s64 28.7 64 64-28.7 64-64 64zm-47.5-32.5c-2.6 0-4.7 2.1-4.7 4.7s2.1 4.7 4.7 4.7h95c2.6 0 4.7-2.1 4.7-4.7s-2.1-4.7-4.7-4.7H16.5zm0-19c-2.6 0-4.7 2.1-4.7 4.7s2.1 4.7 4.7 4.7h95c2.6 0 4.7-2.1 4.7-4.7s-2.1-4.7-4.7-4.7H16.5z"/></svg>',
    LTC: '<svg viewBox="0 0 128 128" xmlns="http://www.w3.org/2000/svg"><path fill="#BFBBBB" d="M64 128C28.7 128 0 99.3 0 64S28.7 0 64 0s64 28.7 64 64-28.7 64-64 64zm-16.5-40.5c0 2.6 2.1 4.7 4.7 4.7h9.3v19c0 2.6 2.1 4.7 4.7 4.7s4.7-2.1 4.7-4.7v-19h9.3c2.6 0 4.7-2.1 4.7-4.7s-2.1-4.7-4.7-4.7h-9.3v-19c0-2.6-2.1-4.7-4.7-4.7s-4.7 2.1-4.7 4.7v19h-9.3c-2.6 0-4.7 2.1-4.7 4.7s2.1 4.7 4.7 4.7z"/></svg>',
    BCH: '<svg viewBox="0 0 128 128" xmlns="http://www.w3.org/2000/svg"><path fill="#8DC351" d="M64 128C28.7 128 0 99.3 0 64S28.7 0 64 0s64 28.7 64 64-28.7 64-64 64zm-41.5-32.5c0 2.6 2.1 4.7 4.7 4.7h13.5c2.6 0 4.7-2.1 4.7-4.7s-2.1-4.7-4.7-4.7H39c-2.6 0-4.7 2.1-4.7 4.7zm41.5 0c0 2.6 2.1 4.7 4.7 4.7h13.5c2.6 0 4.7-2.1 4.7-4.7s-2.1-4.7-4.7-4.7H80.5c-2.6 0-4.7 2.1-4.7 4.7zm0 19c0 2.6 2.1 4.7 4.7 4.7h13.5c2.6 0 4.7-2.1 4.7-4.7s-2.1-4.7-4.7-4.7H80.5c-2.6 0-4.7 2.1-4.7 4.7z"/></svg>',
    SOL: '<svg viewBox="0 0 128 128" xmlns="http://www.w3.org/2000/svg"><path fill="#9945FF" d="M64 128C28.7 128 0 99.3 0 64S28.7 0 64 0s64 28.7 64 64-28.7 64-64 64zm-33.5-40.5c-2.1 3.7-6.1 5.6-9.8 4.2-3.7-1.4-5.6-5.4-4.2-9.1l10.5-18.7c1.4-3.7 5.4-5.6 9.1-4.2 3.7 1.4 5.6 5.4 4.2 9.1l-10.5 18.7z"/><path fill="#14F195" d="M64 128C28.7 128 0 99.3 0 64S28.7 0 64 0s64 28.7 64 64-28.7 64-64 64zm19.5-40.5c2.1 3.7 6.1 5.6 9.8 4.2 3.7-1.4 5.6-5.4 4.2-9.1l-10.5-18.7c-1.4-3.7-5.4-5.6-9.1-4.2-3.7 1.4-5.6 5.4-4.2 9.1l10.5 18.7z"/></svg>',
    DOGE: '<svg viewBox="0 0 128 128" xmlns="http://www.w3.org/2000/svg"><path fill="#C2A633" d="M64 128C28.7 128 0 99.3 0 64S28.7 0 64 0s64 28.7 64 64-28.7 64-64 64zm-8.5-47c-2.6 0-4.7 2.1-4.7 4.7s2.1 4.7 4.7 4.7 4.7-2.1 4.7-4.7-2.1-4.7-4.7-4.7zm17 0c-2.6 0-4.7 2.1-4.7 4.7s2.1 4.7 4.7 4.7 4.7-2.1 4.7-4.7-2.1-4.7-4.7-4.7zm-8.5-23.5c0 2.6-2.1 4.7-4.7 4.7s-4.7-2.1-4.7-4.7 2.1-4.7 4.7-4.7 4.7 2.1 4.7 4.7z"/></svg>',
    XRP: '<svg viewBox="0 0 128 128" xmlns="http://www.w3.org/2000/svg"><path fill="#23292F" d="M64 128C28.7 128 0 99.3 0 64S28.7 0 64 0s64 28.7 64 64-28.7 64-64 64zm-47.5 0c0 2.6 2.1 4.7 4.7 4.7h95c2.6 0 4.7-2.1 4.7-4.7s-2.1-4.7-4.7-4.7H16.5c-2.6 0-4.7 2.1-4.7 4.7z"/><path fill="#00A9E0" d="M64 128C28.7 128 0 99.3 0 64S28.7 0 64 0s64 28.7 64 64-28.7 64-64 64zm-16.5-47c0 2.6-2.1 4.7-4.7 4.7s-4.7-2.1-4.7-4.7 2.1-4.7 4.7-4.7 4.7 2.1 4.7 4.7zm33 0c0 2.6-2.1 4.7-4.7 4.7s-4.7-2.1-4.7-4.7 2.1-4.7 4.7-4.7 4.7 2.1 4.7 4.7zm33 0c0 2.6-2.1 4.7-4.7 4.7s-4.7-2.1-4.7-4.7 2.1-4.7 4.7-4.7 4.7 2.1 4.7 4.7z"/></svg>',
    ADA: '<svg viewBox="0 0 128 128" xmlns="http://www.w3.org/2000/svg"><path fill="#0033AD" d="M64 128C28.7 128 0 99.3 0 64S28.7 0 64 0s64 28.7 64 64-28.7 64-64 64zm-33.5-40.5c0 2.6-2.1 4.7-4.7 4.7s-4.7-2.1-4.7-4.7 2.1-4.7 4.7-4.7 4.7 2.1 4.7 4.7zm19.5 0c0 2.6-2.1 4.7-4.7 4.7s-4.7-2.1-4.7-4.7 2.1-4.7 4.7-4.7 4.7 2.1 4.7 4.7zm19.5 0c0 2.6-2.1 4.7-4.7 4.7s-4.7-2.1-4.7-4.7 2.1-4.7 4.7-4.7 4.7 2.1 4.7 4.7zm19.5 0c0 2.6-2.1 4.7-4.7 4.7s-4.7-2.1-4.7-4.7 2.1-4.7 4.7-4.7 4.7 2.1 4.7 4.7z"/></svg>',
    AVAX: '<svg viewBox="0 0 128 128" xmlns="http://www.w3.org/2000/svg"><path fill="#E84142" d="M64 128C28.7 128 0 99.3 0 64S28.7 0 64 0s64 28.7 64 64-28.7 64-64 64zm-32.5-47c-2.6 0-4.7 2.1-4.7 4.7s2.1 4.7 4.7 4.7h65c2.6 0 4.7-2.1 4.7-4.7s-2.1-4.7-4.7-4.7H31.5zm0 31c-2.6 0-4.7 2.1-4.7 4.7s2.1 4.7 4.7 4.7h65c2.6 0 4.7-2.1 4.7-4.7s-2.1-4.7-4.7-4.7H31.5z"/></svg>',
    BNB: '<svg viewBox="0 0 128 128" xmlns="http://www.w3.org/2000/svg"><path fill="#F3BA2F" d="M64 128C28.7 128 0 99.3 0 64S28.7 0 64 0s64 28.7 64 64-28.7 64-64 64zm-41.5-32.5c0 2.6 2.1 4.7 4.7 4.7h13.5c2.6 0 4.7-2.1 4.7-4.7s-2.1-4.7-4.7-4.7H39c-2.6 0-4.7 2.1-4.7 4.7zm41.5 0c0 2.6 2.1 4.7 4.7 4.7h13.5c2.6 0 4.7-2.1 4.7-4.7s-2.1-4.7-4.7-4.7H80.5c-2.6 0-4.7 2.1-4.7 4.7zm0 19c0 2.6 2.1 4.7 4.7 4.7h13.5c2.6 0 4.7-2.1 4.7-4.7s-2.1-4.7-4.7-4.7H80.5c-2.6 0-4.7 2.1-4.7 4.7z"/></svg>',
    DOT: '<svg viewBox="0 0 128 128" xmlns="http://www.w3.org/2000/svg"><path fill="#E6007A" d="M64 128C28.7 128 0 99.3 0 64S28.7 0 64 0s64 28.7 64 64-28.7 64-64 64zm-33.5-40.5c0 2.6-2.1 4.7-4.7 4.7s-4.7-2.1-4.7-4.7 2.1-4.7 4.7-4.7 4.7 2.1 4.7 4.7zm19.5 0c0 2.6-2.1 4.7-4.7 4.7s-4.7-2.1-4.7-4.7 2.1-4.7 4.7-4.7 4.7 2.1 4.7 4.7zm19.5 0c0 2.6-2.1 4.7-4.7 4.7s-4.7-2.1-4.7-4.7 2.1-4.7 4.7-4.7 4.7 2.1 4.7 4.7zm19.5 0c0 2.6-2.1 4.7-4.7 4.7s-4.7-2.1-4.7-4.7 2.1-4.7 4.7-4.7 4.7 2.1 4.7 4.7z"/></svg>',
    POL: '<svg viewBox="0 0 128 128" xmlns="http://www.w3.org/2000/svg"><path fill="#8247E5" d="M64 128C28.7 128 0 99.3 0 64S28.7 0 64 0s64 28.7 64 64-28.7 64-64 64zm-33.5-40.5c0 2.6-2.1 4.7-4.7 4.7s-4.7-2.1-4.7-4.7 2.1-4.7 4.7-4.7 4.7 2.1 4.7 4.7zm19.5 0c0 2.6-2.1 4.7-4.7 4.7s-4.7-2.1-4.7-4.7 2.1-4.7 4.7-4.7 4.7 2.1 4.7 4.7zm19.5 0c0 2.6-2.1 4.7-4.7 4.7s-4.7-2.1-4.7-4.7 2.1-4.7 4.7-4.7 4.7 2.1 4.7 4.7zm19.5 0c0 2.6-2.1 4.7-4.7 4.7s-4.7-2.1-4.7-4.7 2.1-4.7 4.7-4.7 4.7 2.1 4.7 4.7z"/></svg>',
    TON: '<svg viewBox="0 0 128 128" xmlns="http://www.w3.org/2000/svg"><path fill="#0088CC" d="M64 128C28.7 128 0 99.3 0 64S28.7 0 64 0s64 28.7 64 64-28.7 64-64 64zm-47.5 0c0 2.6 2.1 4.7 4.7 4.7h95c2.6 0 4.7-2.1 4.7-4.7s-2.1-4.7-4.7-4.7H16.5c-2.6 0-4.7 2.1-4.7 4.7z"/><path fill="#0055AA" d="M64 128C28.7 128 0 99.3 0 64S28.7 0 64 0s64 28.7 64 64-28.7 64-64 64zm-16.5-47c0 2.6-2.1 4.7-4.7 4.7s-4.7-2.1-4.7-4.7 2.1-4.7 4.7-4.7 4.7 2.1 4.7 4.7zm33 0c0 2.6-2.1 4.7-4.7 4.7s-4.7-2.1-4.7-4.7 2.1-4.7 4.7-4.7 4.7 2.1 4.7 4.7zm33 0c0 2.6-2.1 4.7-4.7 4.7s-4.7-2.1-4.7-4.7 2.1-4.7 4.7-4.7 4.7 2.1 4.7 4.7z"/></svg>',
    TRX: '<svg viewBox="0 0 128 128" xmlns="http://www.w3.org/2000/svg"><path fill="#FF0000" d="M64 128C28.7 128 0 99.3 0 64S28.7 0 64 0s64 28.7 64 64-28.7 64-64 64zm-47.5 0c0 2.6 2.1 4.7 4.7 4.7h95c2.6 0 4.7-2.1 4.7-4.7s-2.1-4.7-4.7-4.7H16.5c-2.6 0-4.7 2.1-4.7 4.7z"/><path fill="#E60000" d="M64 128C28.7 128 0 99.3 0 64S28.7 0 64 0s64 28.7 64 64-28.7 64-64 64zm-16.5-47c0 2.6-2.1 4.7-4.7 4.7s-4.7-2.1-4.7-4.7 2.1-4.7 4.7-4.7 4.7 2.1 4.7 4.7zm33 0c0 2.6-2.1 4.7-4.7 4.7s-4.7-2.1-4.7-4.7 2.1-4.7 4.7-4.7 4.7 2.1 4.7 4.7zm33 0c0 2.6-2.1 4.7-4.7 4.7s-4.7-2.1-4.7-4.7 2.1-4.7 4.7-4.7 4.7 2.1 4.7 4.7z"/></svg>',
    USDC: '<svg viewBox="0 0 128 128" xmlns="http://www.w3.org/2000/svg"><path fill="#2775CA" d="M64 128C28.7 128 0 99.3 0 64S28.7 0 64 0s64 28.7 64 64-28.7 64-64 64zm-47.5 0c0 2.6 2.1 4.7 4.7 4.7h95c2.6 0 4.7-2.1 4.7-4.7s-2.1-4.7-4.7-4.7H16.5c-2.6 0-4.7 2.1-4.7 4.7z"/><path fill="#1A5BB8" d="M64 128C28.7 128 0 99.3 0 64S28.7 0 64 0s64 28.7 64 64-28.7 64-64 64zm-16.5-47c0 2.6-2.1 4.7-4.7 4.7s-4.7-2.1-4.7-4.7 2.1-4.7 4.7-4.7 4.7 2.1 4.7 4.7zm33 0c0 2.6-2.1 4.7-4.7 4.7s-4.7-2.1-4.7-4.7 2.1-4.7 4.7-4.7 4.7 2.1 4.7 4.7zm33 0c0 2.6-2.1 4.7-4.7 4.7s-4.7-2.1-4.7-4.7 2.1-4.7 4.7-4.7 4.7 2.1 4.7 4.7z"/></svg>',
    USDT: '<svg viewBox="0 0 128 128" xmlns="http://www.w3.org/2000/svg"><path fill="#26A17B" d="M64 128C28.7 128 0 99.3 0 64S28.7 0 64 0s64 28.7 64 64-28.7 64-64 64zm-47.5 0c0 2.6 2.1 4.7 4.7 4.7h95c2.6 0 4.7-2.1 4.7-4.7s-2.1-4.7-4.7-4.7H16.5c-2.6 0-4.7 2.1-4.7 4.7z"/><path fill="#1A8C65" d="M64 128C28.7 128 0 99.3 0 64S28.7 0 64 0s64 28.7 64 64-28.7 64-64 64zm-16.5-47c0 2.6-2.1 4.7-4.7 4.7s-4.7-2.1-4.7-4.7 2.1-4.7 4.7-4.7 4.7 2.1 4.7 4.7zm33 0c0 2.6-2.1 4.7-4.7 4.7s-4.7-2.1-4.7-4.7 2.1-4.7 4.7-4.7 4.7 2.1 4.7 4.7zm33 0c0 2.6-2.1 4.7-4.7 4.7s-4.7-2.1-4.7-4.7 2.1-4.7 4.7-4.7 4.7 2.1 4.7 4.7z"/></svg>',
    MATIC: '<svg viewBox="0 0 128 128" xmlns="http://www.w3.org/2000/svg"><path fill="#8247E5" d="M64 128C28.7 128 0 99.3 0 64S28.7 0 64 0s64 28.7 64 64-28.7 64-64 64zm-33.5-40.5c0 2.6-2.1 4.7-4.7 4.7s-4.7-2.1-4.7-4.7 2.1-4.7 4.7-4.7 4.7 2.1 4.7 4.7zm19.5 0c0 2.6-2.1 4.7-4.7 4.7s-4.7-2.1-4.7-4.7 2.1-4.7 4.7-4.7 4.7 2.1 4.7 4.7zm19.5 0c0 2.6-2.1 4.7-4.7 4.7s-4.7-2.1-4.7-4.7 2.1-4.7 4.7-4.7 4.7 2.1 4.7 4.7zm19.5 0c0 2.6-2.1 4.7-4.7 4.7s-4.7-2.1-4.7-4.7 2.1-4.7 4.7-4.7 4.7 2.1 4.7 4.7z"/></svg>',
};

// Network icons
const NETWORK_ICONS = {
    bitcoin: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2a10 10 0 1 0 10 10A10 10 0 0 0 12 2z"/><path d="M12 6v6l4 2"/></svg>',
    ethereum: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2L2 7l10 5 10-5-10-5zM2 17l10 5 10-5M2 12l10 5 10-5"/></svg>',
    litecoin: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="18" height="18" rx="2"/><path d="M9 12h6M12 9v6"/></svg>',
solana: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2L2 7l10 5 10-5-10-5z"/></svg>',
    bsc: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><path d="M12 6v12M6 12h12"/></svg>',
    polygon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2L2 7l10 5 10-5-10-5zM2 17l10 5 10-5"/></svg>',
    tron: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2L2 7l10 5 10-5-10-5z"/></svg>',
    cardano: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="6"/><circle cx="12" cy="12" r="2"/></svg>',
    avalanche: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2L2 7l10 5 10-5-10-5z"/></svg>',
    polkadot: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="6"/><circle cx="12" cy="12" r="2"/></svg>',
    ton: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2L2 7l10 5 10-5-10-5z"/></svg>',
    dogecoin: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><path d="M12 8v8M8 12h8"/></svg>',
    xrp: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2L2 7l10 5 10-5-10-5z"/></svg>',
};

// Currency metadata
const CURRENCY_META = {
    BTC: { label: 'Bitcoin', symbol: '₿', color: '#F7931A' },
    ETH: { label: 'Ethereum', symbol: 'Ξ', color: '#627EEA' },
    LTC: { label: 'Litecoin', symbol: 'Ł', color: '#BFBBBB' },
    BCH: { label: 'Bitcoin Cash', symbol: 'BCH', color: '#8DC351' },
    SOL: { label: 'Solana', symbol: '◎', color: '#9945FF' },
    DOGE: { label: 'Dogecoin', symbol: 'Ð', color: '#C2A633' },
    XRP: { label: 'XRP', symbol: 'XRP', color: '#23292F' },
    ADA: { label: 'Cardano', symbol: 'ADA', color: '#0033AD' },
    AVAX: { label: 'Avalanche', symbol: 'AVAX', color: '#E84142' },
    BNB: { label: 'BNB', symbol: 'BNB', color: '#F3BA2F' },
    DOT: { label: 'Polkadot', symbol: 'DOT', color: '#E6007A' },
    POL: { label: 'Polygon', symbol: 'POL', color: '#8247E5' },
    TON: { label: 'Toncoin', symbol: 'TON', color: '#0088CC' },
    TRX: { label: 'TRON', symbol: 'TRX', color: '#FF0000' },
    USDC: { label: 'USD Coin', symbol: 'USDC', color: '#2775CA' },
    USDT: { label: 'Tether', symbol: 'USDT', color: '#26A17B' },
    MATIC: { label: 'Polygon', symbol: 'MATIC', color: '#8247E5' },
};

// Helper functions
function getCryptoIcon(code) {
    const upperCode = code?.toUpperCase();
    return CRYPTO_ICONS[upperCode] || null;
}

function getNetworkIcon(code) {
    const lowerCode = code?.toLowerCase();
    return NETWORK_ICONS[lowerCode] || null;
}

function getCurrencyMeta(code) {
    const upperCode = code?.toUpperCase();
    return CURRENCY_META[upperCode] || { label: code, symbol: code, color: '#6B7280' };
}

function getCryptoIconDataUrl(code) {
    const svg = getCryptoIcon(code);
    if (!svg) return null;
    return 'data:image/svg+xml;base64,' + btoa(svg);
}

function getNetworkIconDataUrl(code) {
    const svg = getNetworkIcon(code);
    if (!svg) return null;
    return 'data:image/svg+xml;base64,' + btoa(svg);
}

// Deterministic color for fallback monograms
function getDeterministicColor(str) {
    let hash = 0;
    for (let i = 0; i < str.length; i++) {
        hash = str.charCodeAt(i) + ((hash << 5) - hash);
    }
    
    const colors = [
        '#F7931A', '#627EEA', '#BFBBBB', '#8DC351', '#9945FF',
        '#C2A633', '#23292F', '#0033AD', '#E84142', '#F3BA2F',
        '#E6007A', '#8247E5', '#0088CC', '#FF0000', '#2775CA',
        '#26A17B', '#8DC351', '#FF0000', '#0055AA'
    ];
    
    return colors[Math.abs(hash) % colors.length];
}

// Get monogram (1-3 chars) for fallback
function getMonogram(code) {
    const upper = code?.toUpperCase() || '';
    if (upper.length <= 3) return upper;
    // For longer codes, take first 3 chars
    return upper.slice(0, 3);
}

// Export for module usage
if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
        CRYPTO_ICONS,
        NETWORK_ICONS,
        CURRENCY_META,
        getCryptoIcon,
        getNetworkIcon,
        getCurrencyMeta,
        getCryptoIconDataUrl,
        getNetworkIconDataUrl,
        getDeterministicColor,
        getMonogram
    };
}

// Also expose globally
if (typeof window !== 'undefined') {
    window.CryptoIcons = {
        getCryptoIcon,
        getNetworkIcon,
        getCurrencyMeta,
        getCryptoIconDataUrl,
        getNetworkIconDataUrl,
        getDeterministicColor,
        getMonogram
    };
}