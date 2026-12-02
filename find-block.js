const fs = require('fs');
let content = fs.readFileSync('C:\\Websites\\offer-network-api\\public\\account.html', 'utf8');

const startMarker = '<img class="account-avatar" id="account-avatar" src="/brand.gif" alt="" width="34" height="34" hidden>';
const endMarker = '<div class="account-menu" id="account-menu" hidden>';

// Find the first occurrence of endMarker after startMarker
const startPos = content.indexOf(startMarker);
if (startPos === -1) {
    console.log('Start marker not found');
    process.exit(1);
}

// Find the second occurrence of endMarker (the one after the wallet settings button)
let endPos = content.indexOf(endMarker, startPos);
if (endPos === -1) {
    console.log('End marker not found');
    process.exit(1);
}

// Find the next endMarker after that
endPos = content.indexOf(endMarker, endPos + endMarker.length);
if (endPos === -1) {
    console.log('Second end marker not found');
    process.exit(1);
}

console.log('Start pos:', startPos);
console.log('End pos:', endPos);

// Extract the block to replace
const blockToReplace = content.substring(startPos, endPos);
console.log('Block length:', blockToReplace.length);
console.log('First 200 chars:', JSON.stringify(blockToReplace.substring(0, 200)));