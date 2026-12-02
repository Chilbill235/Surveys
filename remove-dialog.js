const fs = require('fs');
let content = fs.readFileSync('C:\\Websites\\offer-network-api\\public\\account.html', 'utf8');

const dialogStart = '<dialog class="dialog dialog-settings" id="wallet-settings-dialog" aria-labelledby="wallet-settings-title">';
const dialogEnd = '</dialog>\n<dialog class="dialog" id="account-dialog"';

const startPos = content.indexOf(dialogStart);
const endPos = content.indexOf(dialogEnd);

if (startPos !== -1 && endPos !== -1) {
    const newContent = content.substring(0, startPos) + content.substring(endPos);
    fs.writeFileSync('C:\\Websites\\offer-network-api\\public\\account.html', newContent);
    console.log('Wallet settings dialog removed successfully');
} else {
    console.log('Dialog not found');
    console.log('Start:', startPos);
    console.log('End:', endPos);
}