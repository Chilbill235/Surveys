const fs = require('fs');
let content = fs.readFileSync('C:\\Websites\\offer-network-api\\public\\account.html', 'utf8');

const oldBlock = `            <img class="account-avatar" id="account-avatar" src="/brand.gif" alt="" width="34" height="34" hidden>
            <!-- The account menu. -->
            <div class="account-menu" id="account-menu" hidden>
                            on two devices, because there is only ever one copy of it: the one the
                            user is looking at.

                            The panel rather than the settings section, because a preference you
                            cannot see the effect of is a preference you cannot set. It changes the
                            eight rows directly above it, and it is the only place in the app where
                            both are even visible.
                        -->
                        <!-- Wallet settings live in a dialog rather than in this panel.
                             Inline, the two controls pushed the coins list down, and the row a user came
                             to look at was below them. A button in the same place costs nothing and
                             leaves the list where it was. -->
                        <button type="button" class="balance-panel-settings" id="wallet-settings-open"
                                aria-haspopup="dialog" aria-controls="wallet-settings-dialog">
                            <span class="balance-panel-settings-icon" aria-hidden="true">⚙</span>
                            <span>Wallet settings</span>
                        </button>
                    </div>
                </div>
                <!-- The account menu. -->
                <div class="account-menu" id="account-menu" hidden>`;

const newBlock = `            <img class="account-avatar" id="account-avatar" src="/brand.gif" alt="" width="34" height="34" hidden>
            <!-- The balance cluster, identical to the one on the home page and history page.
                 Same reasoning, same markup, so the money controls are in the same place
                 on every page and there is one layout to keep correct rather than three. -->
            <div class="balance-cluster" id="balance-cluster" hidden>
                <div class="balance-popover" id="balance-popover">
                    <button type="button" class="balance-trigger" id="balance-trigger"
                            aria-haspopup="dialog" aria-expanded="false" aria-controls="balance-panel">
                        <span class="visually-hidden">Cash balance</span>
                         <span class="balance-trigger-mark" id="balance-trigger-mark" aria-hidden="true">$</span>
                        <strong class="balance-trigger-amount" id="balance-trigger-amount">--</strong>
                        <span class="account-menu-caret" aria-hidden="true"></span>
                    </button>
                    <div class="balance-panel" id="balance-panel" role="dialog" aria-labelledby="balance-panel-title" hidden>
                        <div class="balance-panel-head">
                            <p class="balance-panel-eyebrow" id="balance-panel-title">Cash Balance</p>
                            <strong class="balance-panel-cash" id="balance-panel-cash">--</strong>
                            <span class="balance-panel-sub" id="balance-panel-sub">Available cash</span>
                            <!-- How fresh that figure is. The topbar's \`#live-indicator\` answers
                                 whether the connection is up; this answers whether the number is
                                 the one your account holds. Same id as the history page's, so
                                 \`paintBalanceFreshness\` is shared. -->
                            <p class="account-freshness" id="account-freshness" aria-live="polite">
                                <span class="account-freshness-dot" aria-hidden="true"></span>
                                <span id="account-freshness-text">Checking your balance</span>
                            </p>
                        </div>
                        <h3 class="balance-panel-title" id="coin-list-title">Coins</h3>
                        <dl class="coin-list" id="coin-list" aria-labelledby="coin-list-title">
                            <div class="coin-list-empty" id="coin-list-empty">Loading&hellip;</div>
                        </dl>
                    </div>
                </div>
                <button type="button" class="button button-accent header-wallet" id="header-wallet-btn" disabled>Wallet</button>
            </div>
            <!-- The account menu. -->
            <div class="account-menu" id="account-menu" hidden>`;

if (content.includes(oldBlock)) {
    content = content.replace(oldBlock, newBlock);
    fs.writeFileSync('C:\\Websites\\offer-network-api\\public\\account.html', content);
    console.log('Replaced successfully');
} else {
    console.log('Block not found!');
    // Debug: check if oldBlock is a substring
    console.log('Content length:', content.length);
    console.log('OldBlock length:', oldBlock.length);
}