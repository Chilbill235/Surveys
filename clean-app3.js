const fs = require('fs');
let content = fs.readFileSync('C:\\Websites\\offer-network-api\\public\\app.js', 'utf8');

// Replace using a more flexible approach - find the pattern and replace
const pattern = /    const settingsOpen = document\.getElementById\('wallet-settings-open'\);\r\n    const settingsDialog = document\.getElementById\('wallet-settings-dialog'\);\r\n    settingsOpen\?\.addEventListener\('click', \(\) => settingsDialog\?\.showModal\(\)\);\r\n    document\.getElementById\('wallet-settings-close'\)\?\.addEventListener\('click', \(\) => settingsDialog\?\.close\(\)\);\r\n}/g;

if (pattern.test(content)) {
    content = content.replace(pattern, '}');
    fs.writeFileSync('C:\\Websites\\offer-network-api\\public\\app.js', content);
    console.log('Replaced successfully');
} else {
    console.log('Pattern not found');
}