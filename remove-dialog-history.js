const fs = require('fs');
let content = fs.readFileSync('C:\\Websites\\offer-network-api\\public\\history.html', 'utf8');

const dialogStart = '<dialog class="dialog dialog-settings" id="wallet-settings-dialog" aria-labelledby="wallet-settings-title">';
const startPos = content.indexOf(dialogStart);

if (startPos === -1) {
    console.log('Dialog start not found');
    process.exit(1);
}

let endPos = content.indexOf('</dialog>', startPos);
if (endPos === -1) {
    console.log('Dialog end not found');
    process.exit(1);
}

endPos += 8;

console.log('Start:', startPos, 'End:', endPos);
console.log('Dialog length:', endPos - startPos);

const newContent = content.substring(0, startPos) + content.substring(endPos);
fs.writeFileSync('C:\\Websites\\offer-network-api\\public\\history.html', newContent);
console.log('Dialog removed successfully');