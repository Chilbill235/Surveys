const fs = require('fs');
let content = fs.readFileSync('C:\\Websites\\offer-network-api\\public\\index.html', 'utf8');

const marker = `    </dialog>

    <!-- Contact support -->
    <dialog class="dialog dialog-contact" id="contact-dialog" aria-labelledby="contact-title">`;

const insertHtml = `    </dialog>

    <!-- Wallet Settings Dialog -->
    <dialog class="dialog dialog-settings" id="wallet-settings-dialog" aria-labelledby="wallet-settings-title">
        <form class="dialog-panel" id="wallet-settings">
            <div class="dialog-heading">
                <div>
                    <p class="eyebrow">Wallet</p>
                    <h2 id="wallet-settings-title">Wallet settings</h2>
                </div>
                <button type="button" class="icon-button" id="wallet-settings-close" aria-label="Close wallet settings">
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                        <line x1="18" y1="6" x2="6" y2="18"></line>
                        <line x1="6" y1="6" x2="18" y2="18"></line>
                    </svg>
                </button>
            </div>

            <div class="wallet-setting-list">
                <label class="wallet-setting">
                    <span class="wallet-setting-text">
                        <span class="wallet-setting-name">Hide empty balances</span>
                        <span class="wallet-setting-note">Only show coins you hold something of.</span>
                    </span>
                    <input type="checkbox" class="wallet-switch" id="wallet-hide-zero">
                </label>

                <label class="wallet-setting">
                    <span class="wallet-setting-text">
                        <span class="wallet-setting-name">Show USD value</span>
                        <span class="wallet-setting-note">Put each coin's dollar value beside its amount.</span>
                    </span>
                    <input type="checkbox" class="wallet-switch" id="wallet-show-fiat">
                </label>

                <label class="wallet-setting">
                    <span class="wallet-setting-text">
                        <span class="wallet-setting-name">Sounds</span>
                        <span class="wallet-setting-note">Play a tone when money arrives or leaves.</span>
                    </span>
                    <input type="checkbox" class="wallet-switch" id="wallet-sounds">
                </label>

                <label class="wallet-setting">
                    <span class="wallet-setting-text">
                        <span class="wallet-setting-name">Require withdrawal code</span>
                        <span class="wallet-setting-note">Require a 6-digit email code for every withdrawal.</span>
                    </span>
                    <input type="checkbox" class="wallet-switch" id="wallet-require-withdrawal-code">
                </label>
            </div>

            <div class="dialog-actions">
                <button class="button button-accent" type="submit" id="wallet-settings-save">Save settings</button>
            </div>
            <p class="wallet-setting-status" id="wallet-settings-status" role="status" aria-live="polite"></p>
        </form>
    </dialog>

    <!-- Contact support -->
    <dialog class="dialog dialog-contact" id="contact-dialog" aria-labelledby="contact-title">`;

const newContent = content.replace(
    '    </dialog>\n\n    <!-- Contact support -->\n    <dialog class="dialog dialog-contact" id="contact-dialog" aria-labelledby="contact-title">',
    `    </dialog>

    <!-- Wallet Settings Dialog -->
    <dialog class="dialog dialog-settings" id="wallet-settings-dialog" aria-labelledby="wallet-settings-title">
        <form class="dialog-panel" id="wallet-settings">
            <div class="dialog-heading">
                <div>
                    <p class="eyebrow">Wallet</p>
                    <h2 id="wallet-settings-title">Wallet settings</h2>
                </div>
                <button type="button" class="icon-button" id="wallet-settings-close" aria-label="Close wallet settings">
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                        <line x1="18" y1="6" x2="6" y2="18"></line>
                        <line x1="6" y1="6" x2="18" y2="18"></line>
                    </svg>
                </button>
            </div>

            <div class="wallet-setting-list">
                <label class="wallet-setting">
                    <span class="wallet-setting-text">
                        <span class="wallet-setting-name">Hide empty balances</span>
                        <span class="wallet-setting-note">Only show coins you hold something of.</span>
                    </span>
                    <input type="checkbox" class="wallet-switch" id="wallet-hide-zero">
                </label>

                <label class="wallet-setting">
                    <span class="wallet-setting-text">
                        <span class="wallet-setting-name">Show USD value</span>
                        <span class="wallet-setting-note">Put each coin's dollar value beside its amount.</span>
                    </span>
                    <input type="checkbox" class="wallet-switch" id="wallet-hide-zero">
                </label>

                <label class="wallet-setting">
                    <span class="wallet-setting-text">
                        <span class="wallet-setting-name">Show USD value</span>
                        <span class="wallet-setting-note">Put each coin's dollar value beside its amount.</span>
                    </span>
                    <input type="checkbox" class="wallet-switch" id="wallet-show-fiat">
                </label>

                <label class="wallet-setting">
                    <span class="wallet-setting-text">
                        <span class="wallet-setting-name">Sounds</span>
                        <span class="wallet-setting-note">Play a tone when money arrives or leaves.</span>
                    </span>
                    <input type="checkbox" class="wallet-switch" id="wallet-sounds">
                </label>

                <label class="wallet-setting">
                    <span class="wallet-setting-text">
                        <span class="wallet-setting-name">Require withdrawal code</span>
                        <span class="wallet-setting-note">Require a 6-digit email code for every withdrawal.</span>
                    </span>
                    <input type="checkbox" class="wallet-switch" id="wallet-require-withdrawal-code">
                </label>
            </div>

            <div class="dialog-actions">
                <button class="button button-accent" type="submit" id="wallet-settings-save">Save settings</button>
            </div>
            <p class="wallet-setting-status" id="wallet-settings-status" role="status" aria-live="polite"></p>
        </form>
    </dialog>

    <!-- Contact support -->
    <dialog class="dialog dialog-contact" id="contact-dialog" aria-labelledby="contact-title">`
);

if (newContent !== content) {
    fs.writeFileSync('C:\\Websites\\offer-network-api\\public\\index.html', newContent);
    console.log('Replaced successfully');
} else {
    console.log('Replacement failed - marker not found');
}