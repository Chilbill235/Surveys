const fs = require('fs');
let content = fs.readFileSync('C:\\Websites\\offer-network-api\\public\\history.html', 'utf8');

// Find the position after the cashier dialog closes and before contact dialog
const marker = '    </dialog>\n\n\n    >\n\n    <!-- Contact support -->';
const pos = content.indexOf(marker);

if (pos === -1) {
    console.log('Marker not found');
    // Try alternative
    const altMarker = '    </dialog>\n\n\n    >\n\n    <!-- Contact support -->';
    const pos2 = content.indexOf(altMarker);
    console.log('Alt marker pos:', pos2);
    process.exit(1);
}

console.log('Found at position:', pos);

const insertHtml = `\n    <!-- Wallet Settings Dialog -->\n    <dialog class="dialog dialog-settings" id="wallet-settings-dialog" aria-labelledby="wallet-settings-title">\n        <form class="dialog-panel" id="wallet-settings">\n            <div class="dialog-heading">\n                <div>\n                    <p class="eyebrow">Wallet</p>\n                    <h2 id="wallet-settings-title">Wallet settings</h2>\n                </div>\n                <button type="button" class="icon-button" id="wallet-settings-close" aria-label="Close wallet settings">\n                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">\n                        <line x1="18" y1="6" x2="6" y2="18"></line>\n                        <line x1="6" y1="6" x2="18" y2="18"></line>\n                    </svg>\n                </button>\n            </div>\n\n            <div class="wallet-setting-list">\n                <label class="wallet-setting">\n                    <span class="wallet-setting-text">\n                        <span class="wallet-setting-name">Hide empty balances</span>\n                        <span class="wallet-setting-note">Only show coins you hold something of.</span>\n                    </span>\n                    <input type="checkbox" class="wallet-switch" id="wallet-hide-zero">\n                </label>\n\n                <label class="wallet-setting">\n                    <span class="wallet-setting-text">\n                        <span class="wallet-setting-name">Show USD value</span>\n                        <span class="wallet-setting-note">Put each coin's dollar value beside its amount.</span>\n                    </span>\n                    <input type="checkbox" class="wallet-switch" id="wallet-show-fiat">\n                </label>\n\n                <label class="wallet-setting">\n                    <span class="wallet-setting-text">\n                        <span class="wallet-setting-name">Sounds</span>\n                        <span class="wallet-setting-note">Play a tone when money arrives or leaves.</span>\n                    </span>\n                    <input type="checkbox" class="wallet-switch" id="wallet-sounds">\n                </label>\n\n                <label class="wallet-setting">\n                    <span class="wallet-setting-text">\n                        <span class="wallet-setting-name">Require withdrawal code</span>\n                        <span class="wallet-setting-note">Require a 6-digit email code for every withdrawal.</span>\n                    </span>\n                    <input type="checkbox" class="wallet-switch" id="wallet-require-withdrawal-code">\n                </label>\n            </div>\n\n            <div class="dialog-actions">\n                <button class="button button-accent" type="submit" id="wallet-settings-save">Save settings</button>\n            </div>\n            <p class="wallet-setting-status" id="wallet-settings-status" role="status" aria-live="polite"></p>\n        </form>\n    </dialog>\n\n    <!-- Contact support -->`;

const newContent = content.replace(marker, insertHtml);

if (newContent !== content) {
    fs.writeFileSync('C:\\Websites\\offer-network-api\\public\\history.html', newContent);
    console.log('Replaced successfully');
} else {
    console.log('Replacement failed - marker not found');
}