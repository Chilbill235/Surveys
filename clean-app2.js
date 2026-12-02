const fs = require('fs');
let content = fs.readFileSync('C:\\Websites\\offer-network-api\\public\\app.js', 'utf8');

const oldBlock = `
    const settingsOpen = document.getElementById('wallet-settings-open');
    const settingsDialog = document.getElementById('wallet-settings-dialog');
    settingsOpen?.addEventListener('click', () => settingsDialog?.showModal());
    document.getElementById('wallet-settings-close')?.addEventListener('click', () => settingsDialog?.close());
}
`;

const newBlock = `}
`;

if (content.includes(oldBlock)) {
    content = content.replace(oldBlock, newBlock);
    fs.writeFileSync('C:\\Websites\\offer-network-api\\public\\app.js', content);
    console.log('Replaced successfully');
} else {
    console.log('Block not found!');
}