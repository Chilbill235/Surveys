const fs = require('fs');
let content = fs.readFileSync('C:\\Websites\\offer-network-api\\public\\account.html', 'utf8');

const startMarker = '<img class="account-avatar" id="account-avatar" src="/brand.gif" alt="" width="34" height="34" hidden>';
const endMarker = '<div class="account-menu" id="account-menu" hidden>';

const startPos = content.indexOf(startMarker);
let endPos = content.indexOf(endMarker, startPos);
endPos = content.indexOf(endMarker, endPos + endMarker.length);

const oldBlock = content.substring(startPos, endPos);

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

if (content.substring(startPos, endPos) === oldBlock) {
    content = content.substring(0, startPos) + newBlock + content.substring(endPos);
    fs.writeFileSync('C:\\Websites\\offer-network-api\\public\\account.html', content);
    console.log('Replaced successfully');
} else {
    console.log('Content mismatch!');
    console.log('Expected:', JSON.stringify(oldBlock.substring(0, 100)));
    console.log('Actual:', JSON.stringify(content.substring(startPos, startPos + 100)));
}