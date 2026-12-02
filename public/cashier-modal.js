/* ==========================================================================
   Cashier Modal - Refactored with DarkSelect component and prefetching
   ========================================================================== */

// CashierModal - Main controller for the Cashier modal
class CashierModal {
    constructor() {
        this.dialog = document.getElementById('cashier-dialog');
        this.activeTab = 'deposit';
        this.depositState = { currency: '', network: '', address: '', qrDataUrl: '' };
        this.withdrawState = { asset: '', network: '' };
        this.tipState = { username: '', amount: '' };
        this._initialized = false;
        this._listeners = new Map();
        
        if (this.dialog) {
            this.init();
        }
    }

    init() {
        this.setupTabs();
        this.setupEventListeners();
        this.setupDarkSelects();
        this.loadInitialData();
    }

    setupTabs() {
        this.tabs = this.dialog.querySelectorAll('.cashier-tab');
        this.panels = this.dialog.querySelectorAll('.cashier-tabpanel');
        
        this.tabs.forEach(tab => {
            tab.addEventListener('click', () => this.switchTab(tab.dataset.cashierTab));
        });
    }

    switchTab(tabName) {
        if (this.activeTab === tabName) return;
        
        this.activeTab = tabName;
        
        // Update tabs
        this.tabs.forEach(tab => {
            const isActive = tab.dataset.cashierTab === tabName;
            tab.classList.toggle('is-active', isActive);
            tab.setAttribute('aria-selected', isActive);
        });
        
        // Update panels
        this.panels.forEach(panel => {
            const isActive = panel.id === `cashier-panel-${tabName}`;
            panel.hidden = !isActive;
            panel.classList.toggle('is-active', isActive);
        });
        
        // Load data for the active tab
        this.loadTabData(tabName);
    }

    async loadTabData(tabName) {
        switch (tabName) {
            case 'deposit':
                await this.loadDepositOptions();
                break;
            case 'withdraw':
                await this.loadWithdrawalOptions();
                this.refreshBalance();
                break;
            case 'tip':
                this.syncTipBalance();
                this.loadTipHistory();
                break;
        }
    }

    async loadDepositOptions() {
        const currencySelect = this.dialog.querySelector('#cashier-deposit-currency');
        const networkSelect = this.dialog.querySelector('#cashier-deposit-network');
        const submitBtn = this.dialog.querySelector('#cashier-deposit-submit');
        
        if (!currencySelect || !networkSelect) return;
        
        currencySelect.disabled = true;
        currencySelect.placeholder = 'Loading...';
        
        try {
            // Get options from store (prefetched or fetch now)
            const cashierStore = window.cashierStore;
            const depositOptions = await cashierStore.getDepositOptions();
            this.depositOptions = depositOptions;
            
            const { getCryptoIcon, getCurrencyMeta, getDeterministicColor, getMonogram } = window.CryptoIcons;
            
            // Use server-provided currencies
            const serverCurrencies = depositOptions.cryptoCurrencies || [];
            const providerMinimums = depositOptions.minimums || {};
            const providerMaximums = depositOptions.maximums || {};
            const cryptoAvailable = depositOptions.cryptoAvailable !== false;
            const appMinimumUsd = depositOptions.appMinimumUsd || depositOptions.minimumUsd || 1;
            
            // Build assets list from server data
            const allAssets = [
                { code: 'BTC', label: 'Bitcoin', symbol: '₿' },
                { code: 'ETH', label: 'Ethereum', symbol: 'Ξ' },
                { code: 'LTC', label: 'Litecoin', symbol: 'Ł' },
                { code: 'BCH', label: 'Bitcoin Cash', symbol: 'BCH' },
                { code: 'SOL', label: 'Solana', symbol: '◎' },
                { code: 'DOGE', label: 'Dogecoin', symbol: 'Ð' },
                { code: 'XRP', label: 'XRP', symbol: 'XRP' },
                { code: 'ADA', label: 'Cardano', symbol: 'ADA' },
                { code: 'AVAX', label: 'Avalanche', symbol: 'AVAX' },
                { code: 'BNB', label: 'BNB', symbol: 'BNB' },
                { code: 'DOT', label: 'Polkadot', symbol: 'DOT' },
                { code: 'POL', label: 'Polygon', symbol: 'POL' },
                { code: 'TON', label: 'Toncoin', symbol: 'TON' },
                { code: 'TRX', label: 'TRON', symbol: 'TRX' },
                { code: 'USDC', label: 'USD Coin', symbol: 'USDC' },
                { code: 'USDT', label: 'Tether', symbol: 'USDT' },
                { code: 'MATIC', label: 'Polygon', symbol: 'MATIC' },
            ];
            
            // Filter to only available currencies from server
            const availableAssets = allAssets.filter(asset => 
                serverCurrencies.includes(asset.code.toLowerCase()) || cryptoAvailable
            );
            
            // Build options for DarkSelect
            const currencyOptions = availableAssets.map(asset => {
                const meta = { code: asset.code, label: asset.label, symbol: asset.symbol };
                const icon = window.CryptoIcons?.getCryptoIcon(asset.code);
                const metaInfo = window.CryptoIcons?.getCurrencyMeta(asset.code) || { color: '#6B7280' };
                const isAvailable = serverCurrencies.includes(asset.code.toLowerCase()) || cryptoAvailable;
                
                return {
                    value: asset.code,
                    label: `${asset.code} — ${asset.label}`,
                    icon: icon ? `data:image/svg+xml;base64,${btoa(icon)}` : undefined,
                    iconFallback: true,
                    color: metaInfo.color,
                    monogram: asset.code,
                    disabled: !isAvailable
                };
            });
            
            currencySelect.options = currencyOptions;
            currencySelect.placeholder = 'Select coin';
            currencySelect.disabled = false;
            
            // Network will be populated when currency changes
            networkSelect.options = [{ value: '', label: 'Select coin first' }];
            networkSelect.disabled = true;
            
            // Set up currency change handler
            currencySelect.removeEventListener('change', this._handleCurrencyChange);
            this._handleCurrencyChange = async (e) => {
                const currency = e.detail.value;
                this.depositState.currency = currency;
                networkSelect.options = [{ value: '', label: 'Select network' }];
                networkSelect.disabled = true;
                submitBtn.disabled = true;
                
                if (!currency) return;
                
                const { getNetworksForCurrency } = window.CryptoIcons;
                const networks = getNetworksForCurrency(currency);
                
                const networkOptions = networks.map(net => ({
                    value: net.code,
                    label: net.name || net.code,
                    icon: window.CryptoIcons?.getNetworkIcon(net.code) ? 
                        `data:image/svg+xml;base64,${btoa(window.CryptoIcons.getNetworkIcon(net.code))}` : undefined,
                    iconFallback: true,
                    color: '#6B7280',
                    monogram: net.code.slice(0, 3).toUpperCase(),
                    disabled: false
                }));
                
                networkSelect.options = networkOptions;
                networkSelect.disabled = networks.length === 0;
                networkSelect.placeholder = networks.length === 1 ? networks[0].name : 'Select network';
                
                if (networks.length === 1) {
                    networkSelect.value = networks[0].code;
                    this.depositState.network = networks[0].code;
                    submitBtn.disabled = false;
                }
            };
            currencySelect.addEventListener('change', this._handleCurrencyChange);
            
            // Network change handler
            networkSelect.removeEventListener('change', this._handleNetworkChange);
            this._handleNetworkChange = (e) => {
                this.depositState.network = e.detail.value;
                submitBtn.disabled = !this.depositState.currency || !this.depositState.network;
            };
            networkSelect.addEventListener('change', this._handleNetworkChange);
            
            // Form submit
            const form = this.dialog.querySelector('#cashier-deposit-form');
            if (form) {
                form.onsubmit = async (e) => {
                    e.preventDefault();
                    await this.createDepositAddress();
                };
            }
            
        } catch (err) {
            console.error('Failed to load deposit options:', err);
            this.setDepositMessage('Failed to load deposit options. Please try again.', 'error');
        }
    }

    async loadWithdrawalOptions() {
        const currencySelect = this.dialog.querySelector('#cashier-withdraw-currency');
        const networkSelect = this.dialog.querySelector('#cashier-withdraw-network');
        
        if (!currencySelect || !networkSelect) return;
        
        currencySelect.disabled = true;
        currencySelect.placeholder = 'Loading...';
        
        try {
            const cashierStore = window.cashierStore;
            const options = await cashierStore.getWithdrawalOptions();
            
            const { getCryptoIcon, getCurrencyMeta } = window.CryptoIcons;
            
            const assets = options.assets || [];
            
            const currencyOptions = assets.map(asset => {
                const meta = { code: asset.code, label: asset.label, symbol: asset.symbol };
                const icon = window.CryptoIcons?.getCryptoIcon(asset.code);
                const metaInfo = window.CryptoIcons?.getCurrencyMeta(asset.code) || { color: '#6B7280' };
                
                return {
                    value: asset.code,
                    label: `${asset.code} — ${asset.label} ${asset.symbol ? `(${asset.symbol})` : ''}`,
                    icon: window.CryptoIcons?.getCryptoIcon(asset.code) ? 
                        `data:image/svg+xml;base64,${btoa(window.CryptoIcons.getCryptoIcon(asset.code))}` : undefined,
                    iconFallback: true,
                    color: metaInfo.color,
                    monogram: asset.code,
                    disabled: false,
                    networks: asset.networks || []
                };
            });
            
            currencySelect.options = currencyOptions;
            currencySelect.placeholder = 'Select coin';
            currencySelect.disabled = false;
            
            networkSelect.options = [{ value: '', label: 'Select coin first' }];
            networkSelect.disabled = true;
            
            // Currency change handler
            currencySelect.removeEventListener('change', this._handleWithdrawCurrencyChange);
            this._handleWithdrawCurrencyChange = async (e) => {
                const currency = e.detail.value;
                this.withdrawState.asset = currency;
                networkSelect.options = [{ value: '', label: 'Select network' }];
                networkSelect.disabled = true;
                
                if (!currency) return;
                
                const selectedAsset = window.cashierStore._withdrawalOptions?.assets?.find(a => a.code === currency);
                const networks = selectedAsset?.networks || [];
                
                const networkOptions = networks.map(net => ({
                    value: net.value || net.code,
                    label: net.label || net.code,
                    icon: window.CryptoIcons?.getNetworkIcon(net.code) ? 
                        `data:image/svg+xml;base64,${btoa(window.CryptoIcons.getNetworkIcon(net.code))}` : undefined,
                    iconFallback: true,
                    color: '#6B7280',
                    monogram: (net.code || '').slice(0, 3).toUpperCase(),
                    disabled: false,
                    data: net
                }));
                
                networkSelect.options = networkOptions;
                networkSelect.disabled = networks.length === 0;
                this.updateWithdrawFields();
            };
            currencySelect.addEventListener('change', this._handleWithdrawCurrencyChange);
            
            // Network change handler
            networkSelect.removeEventListener('change', this._handleWithdrawNetworkChange);
            this._handleWithdrawNetworkChange = (e) => {
                this.withdrawState.network = e.detail.value;
                this.updateWithdrawFields();
            };
            networkSelect.addEventListener('change', this._handleWithdrawNetworkChange);
            
            // Form submit
            const form = this.dialog.querySelector('#cashier-withdraw-form');
            if (form) {
                form.onsubmit = async (e) => {
                    e.preventDefault();
                    await this.submitWithdrawal();
                };
            }
            
            // Max button
            const maxBtn = this.dialog.querySelector('#cashier-withdraw-max');
            if (maxBtn) {
                maxBtn.onclick = () => {
                    const amountInput = this.dialog.querySelector('#cashier-withdraw-amount');
                    const available = parseFloat(this.dialog.querySelector('#cashier-withdraw-available')?.textContent?.replace(/[^0-9.]/g, '') || '0');
                    if (amountInput && available > 0) {
                        amountInput.value = available.toFixed(2);
                        amountInput.dispatchEvent(new Event('input'));
                    }
                };
            }
            
            // Amount input conversion
            const amountInput = this.dialog.querySelector('#cashier-withdraw-amount');
            if (amountInput) {
                amountInput.addEventListener('input', () => this.updateWithdrawConversion());
            }
            
        } catch (err) {
            console.error('Failed to load withdrawal options:', err);
            this.setWithdrawMessage('Failed to load withdrawal options. Please try again.', 'error');
        }
    }

    updateWithdrawFields() {
        const networkSelect = this.dialog.querySelector('#cashier-withdraw-network');
        const selectedOption = networkSelect?.options[networkSelect.selectedIndex];
        const networkData = selectedOption?.data;
        
        const requiresTag = networkData?.requiresDestinationTag || false;
        const addressHint = networkData?.addressHint || '';
        const estimatedFee = networkData?.estimatedFeeCoin;
        
        const tagField = this.dialog.querySelector('#cashier-withdraw-tag-field');
        const tagInput = this.dialog.querySelector('#cashier-withdraw-tag');
        const addressHintEl = this.dialog.querySelector('#cashier-withdraw-address-hint');
        const feeHint = this.dialog.querySelector('#cashier-withdraw-fee-hint');
        const submitBtn = this.dialog.querySelector('#cashier-withdraw-submit');
        const amountInput = this.dialog.querySelector('#cashier-withdraw-amount');
        const addressInput = this.dialog.querySelector('#cashier-withdraw-address');
        
        if (tagField) tagField.hidden = !requiresTag;
        if (tagInput) tagInput.required = requiresTag;
        if (addressHintEl) addressHintEl.textContent = addressHint || '';
        
        if (feeHint && estimatedFee) {
            feeHint.textContent = `Network fee: ~${estimatedFee}`;
        } else if (feeHint) {
            feeHint.textContent = 'Network fee: varies by network';
        }
        
        const balance = parseFloat(this.dialog.querySelector('#cashier-withdraw-available')?.textContent?.replace(/[^0-9.]/g, '') || '0');
        const hasBalance = balance >= 1;
        const hasAddress = addressInput && addressInput.value.trim().length > 0;
        const hasAmount = amountInput && parseFloat(amountInput.value) >= 1;
        
        if (submitBtn) {
            submitBtn.disabled = !(this.withdrawState.asset && this.withdrawState.network && hasAddress && hasAmount && hasBalance);
        }
        
        this.updateWithdrawConversion();
    }

    updateWithdrawConversion() {
        const amountInput = this.dialog.querySelector('#cashier-withdraw-amount');
        const conversion = this.dialog.querySelector('#cashier-withdraw-conversion');
        const conversionValue = this.dialog.querySelector('#cashier-withdraw-conversion-value');
        const symbolEl = this.dialog.querySelector('#cashier-withdraw-symbol');
        
        if (!amountInput || !conversion || !conversionValue) return;
        
        const amount = parseFloat(amountInput.value);
        const asset = this.withdrawState.asset;
        
        if (!isNaN(amount) && amount > 0 && asset) {
            conversion.hidden = false;
            if (['USDT', 'USDC', 'BUSD', 'DAI'].includes(asset.toUpperCase())) {
                conversionValue.textContent = `${amount.toFixed(2)} ${asset.toUpperCase()}`;
            } else {
                conversionValue.textContent = `${amount.toFixed(8)} ${asset.toUpperCase()}`;
            }
            if (symbolEl) symbolEl.textContent = '$';
        } else {
            conversion.hidden = true;
        }
    }

    async loadTabData(tabName) {
        switch (tabName) {
            case 'deposit':
                await this.loadDepositOptions();
                break;
            case 'withdraw':
                await this.loadWithdrawalOptions();
                this.refreshBalance();
                break;
            case 'tip':
                this.syncTipBalance();
                this.loadTipHistory();
                break;
        }
    }

    setupDarkSelects() {
        // Initialize all dark-select elements in the dialog
        const selects = this.dialog.querySelectorAll('dark-select');
        selects.forEach(select => {
            // Ensure they're properly initialized
            if (select.shadowRoot) {
                select.renderTrigger();
            }
        });
    }

    setupEventListeners() {
        // Close button
        const closeBtn = this.dialog.querySelector('.cashier-close');
        if (closeBtn) {
            closeBtn.addEventListener('click', () => this.close());
        }
        
        // Form submits
        const depositForm = this.dialog.querySelector('#cashier-deposit-form');
        if (depositForm) {
            depositForm.addEventListener('submit', (e) => {
                e.preventDefault();
                this.createDepositAddress();
            });
        }
        
        const withdrawForm = this.dialog.querySelector('#cashier-withdraw-form');
        if (withdrawForm) {
            withdrawForm.addEventListener('submit', (e) => {
                e.preventDefault();
                this.submitWithdrawal();
            });
        }
        
        const tipForm = this.dialog.querySelector('#cashier-tip-form');
        if (tipForm) {
            tipForm.addEventListener('submit', (e) => {
                e.preventDefault();
                this.submitTip();
            });
        }
        
        // Close on backdrop click
        this.dialog.addEventListener('click', (e) => {
            if (e.target === this.dialog) this.close();
        });
        
        // ESC key
        this._handleKeydown = (e) => {
            if (e.key === 'Escape' && this.dialog.open) {
                this.close();
            }
        };
        document.addEventListener('keydown', this._handleKeydown);
    }

    async loadInitialData() {
        // Prefetch options
        const cashierStore = window.cashierStore;
        await cashierStore.prefetchAll();
        
        this._initialized = true;
    }

    async open(tab = 'deposit') {
        if (!this._initialized) {
            await this.loadInitialData();
        }
        this.switchTab(tab);
        this.dialog.showModal();
        
        // Focus first input
        const activePanel = this.dialog.querySelector(`#cashier-panel-${this.activeTab}`);
        if (activePanel) {
            const firstInput = activePanel.querySelector('dark-select, input:not([type="hidden"])');
            if (firstInput) firstInput.focus();
        }
    }

    close() {
        this.dialog.close();
        this.clearMessages();
    }

    clearMessages() {
        const messages = this.dialog.querySelectorAll('.cashier-message');
        messages.forEach(el => {
            el.textContent = '';
            el.hidden = true;
            el.classList.remove('is-error', 'is-success');
        });
    }

    setDepositMessage(text, type) {
        const el = this.dialog.querySelector('#cashier-deposit-message');
        if (el) {
            el.textContent = text;
            el.classList.toggle('is-error', type === 'error');
            el.classList.toggle('is-success', type === 'success');
            el.hidden = !text;
        }
    }

    setWithdrawMessage(text, type) {
        const el = this.dialog.querySelector('#cashier-withdraw-message');
        if (el) {
            el.textContent = text;
            el.classList.toggle('is-error', type === 'error');
            el.classList.toggle('is-success', type === 'success');
            el.hidden = !text;
        }
    }

    setTipMessage(text, type) {
        const el = this.dialog.querySelector('#cashier-tip-message');
        if (el) {
            el.textContent = text;
            el.classList.toggle('is-error', type === 'error');
            el.classList.toggle('is-success', type === 'success');
            el.hidden = !text;
        }
    }

    async createDepositAddress() {
        const submitBtn = this.dialog.querySelector('#cashier-deposit-submit');
        const messageEl = this.dialog.querySelector('#cashier-deposit-message');
        const finePrint = this.dialog.querySelector('#cashier-deposit-fine-print');
        const addressSection = this.dialog.querySelector('#cashier-deposit-address-section');
        const qrSection = this.dialog.querySelector('#cashier-deposit-qr');
        const addressEl = this.dialog.querySelector('#cashier-deposit-address');
        const qrImageEl = this.dialog.querySelector('#cashier-deposit-qr-image');
        const networkNoteEl = this.dialog.querySelector('#cashier-deposit-network-note');
        
        if (!this.depositState.currency || !this.depositState.network) return;
        
        submitBtn.disabled = true;
        submitBtn.textContent = 'Generating...';
        this.setDepositMessage('');
        
        try {
            const { requestJson, authHeaders } = window.AppUtils;
            const response = await requestJson('/api/user/deposits', {
                method: 'POST',
                headers: authHeaders(),
                body: JSON.stringify({
                    method: 'crypto',
                    currency: this.depositState.currency.toLowerCase(),
                    amount: null
                })
            });
            
            if (response.permanent && response.payAddress) {
                this.depositState.address = response.payAddress;
                addressEl.textContent = response.payAddress;
                addressSection.hidden = false;
                
                if (response.qrCodeSvg) {
                    this.depositState.qrDataUrl = response.qrCodeSvg;
                    qrImageEl.innerHTML = response.qrCodeSvg;
                    qrSection.hidden = false;
                }
                
                if (response.networkNote) {
                    networkNoteEl.textContent = response.networkNote;
                }
                
                // Set minimum deposit note from server
                const minDeposit = depositOptions.appMinimumUsd || depositOptions.minimumUsd || 1;
                const notesEl = this.dialog.querySelector('#cashier-deposit-network-note');
                if (notesEl && minDeposit) {
                    const existing = notesEl.textContent;
                    notesEl.textContent = (existing ? existing + ' ' : '') + `Minimum deposit is $${minDeposit.toFixed(2)}.`;
                }
                
                if (response.finePrint) {
                    finePrint.textContent = response.finePrint;
                    finePrint.hidden = false;
                }
                
                // Copy button
                const copyBtn = this.dialog.querySelector('#cashier-deposit-copy');
                if (copyBtn) {
                    copyBtn.onclick = () => {
                        navigator.clipboard.writeText(response.payAddress).then(() => {
                            copyBtn.classList.add('copied');
                            copyBtn.querySelector('.cashier-copy-text').textContent = 'Copied!';
                            setTimeout(() => {
                                copyBtn.classList.remove('copied');
                                copyBtn.querySelector('.cashier-copy-text').textContent = 'Copy';
                            }, 2000);
                        });
                    };
                }
                
                this.setDepositMessage('Deposit address generated successfully.', 'success');
            } else if (response.address) {
                // Alternative response format
                this.depositState.address = response.address;
                addressEl.textContent = response.address;
                addressSection.hidden = false;
                
                if (response.qrCodeSvg) {
                    this.depositState.qrDataUrl = response.qrCodeSvg;
                    qrImageEl.innerHTML = response.qrCodeSvg;
                    qrSection.hidden = false;
                }
                
                if (response.networkNote) {
                    networkNoteEl.textContent = response.networkNote;
                }
                
                if (response.finePrint) {
                    finePrint.textContent = response.finePrint;
                    finePrint.hidden = false;
                }
                
                const copyBtn = this.dialog.querySelector('#cashier-deposit-copy');
                if (copyBtn) {
                    copyBtn.onclick = () => {
                        navigator.clipboard.writeText(response.address).then(() => {
                            copyBtn.classList.add('copied');
                            copyBtn.querySelector('.cashier-copy-text').textContent = 'Copied!';
                            setTimeout(() => {
                                copyBtn.classList.remove('copied');
                                copyBtn.querySelector('.cashier-copy-text').textContent = 'Copy';
                            }, 2000);
                        });
                    };
                }
                
                this.setDepositMessage('Deposit address generated successfully.', 'success');
            } else {
                this.setDepositMessage(response.error || 'Failed to generate deposit address.', 'error');
            }
        } catch (err) {
            console.error('Failed to create deposit address:', err);
            this.setDepositMessage('Failed to generate deposit address. Please try again.', 'error');
        } finally {
            submitBtn.disabled = false;
            submitBtn.textContent = 'Generate deposit address';
        }
    }

    async submitWithdrawal() {
        const submitBtn = this.dialog.querySelector('#cashier-withdraw-submit');
        const addressInput = this.dialog.querySelector('#cashier-withdraw-address');
        const amountInput = this.dialog.querySelector('#cashier-withdraw-amount');
        const tagInput = this.dialog.querySelector('#cashier-withdraw-tag');
        
        const address = addressInput?.value.trim();
        const amount = parseFloat(amountInput?.value);
        const tag = tagInput?.value.trim();
        
        if (!address || isNaN(amount) || amount < 1) return;
        
        submitBtn.disabled = true;
        submitBtn.textContent = 'Processing...';
        this.setWithdrawMessage('');
        
        try {
            const { requestJson, authHeaders } = window.AppUtils;
            const response = await requestJson('/api/user/withdraw', {
                method: 'POST',
                headers: authHeaders(),
                body: JSON.stringify({
                    paymentMethod: 'crypto',
                    paymentAddress: address,
                    assetCode: this.withdrawState.asset,
                    network: this.withdrawState.network,
                    amount,
                    destinationTag: tag || undefined
                })
            });
            
            if (response.requiresConfirmation) {
                this.showWithdrawConfirmation(response);
            } else if (response.success) {
                this.setWithdrawMessage('Withdrawal submitted successfully.', 'success');
                setTimeout(() => {
                    this.resetForms();
                    this.switchTab('withdraw');
                }, 2000);
            } else {
                this.setWithdrawMessage(response.error || 'Withdrawal failed.', 'error');
            }
        } catch (err) {
            console.error('Withdrawal failed:', err);
            this.setWithdrawMessage('Withdrawal failed. Please try again.', 'error');
        } finally {
            submitBtn.disabled = false;
            submitBtn.textContent = 'Withdraw';
        }
    }

    showWithdrawConfirmation(data) {
        const confirmSection = this.dialog.querySelector('#cashier-withdraw-confirm');
        const factsEl = this.dialog.querySelector('#cashier-withdraw-confirm-facts');
        const form = this.dialog.querySelector('#cashier-withdraw-form');
        const submitBtn = this.dialog.querySelector('#cashier-withdraw-submit');
        
        if (form) form.hidden = true;
        if (submitBtn) submitBtn.hidden = true;
        if (confirmSection) confirmSection.hidden = false;
        
        if (factsEl) {
            factsEl.innerHTML = `
                <dt>Coin</dt><dd>${data.currency || data.assetCode}</dd>
                <dt>Network</dt><dd>${data.network}</dd>
                <dt>Address</dt><dd>${data.address || data.paymentAddress}</dd>
                <dt>Amount</dt><dd>${data.amount}</dd>
                ${data.destinationTag ? `<dt>Tag/Memo</dt><dd>${data.destinationTag}</dd>` : ''}
                <dt>Network fee</dt><dd>${data.fee || '$0.01'}</dd>
                <dt>Total</dt><dd>${data.total || data.amount}</dd>
            `;
        }
        
        const sendBtn = this.dialog.querySelector('#cashier-withdraw-code-send');
        if (sendBtn) {
            sendBtn.onclick = async () => {
                sendBtn.disabled = true;
                sendBtn.textContent = 'Sending...';
                try {
const { requestJson, authHeaders } = window.AppUtils;
                    await requestJson('/api/user/withdrawals/code', {
                        method: 'POST',
                        headers: authHeaders(),
                        body: JSON.stringify({})
                    });
                    this.setWithdrawMessage('Verification code sent to your email.', 'success');
                } catch (err) {
                    this.setWithdrawMessage('Failed to send code. Please try again.', 'error');
                } finally {
                    sendBtn.disabled = false;
                    sendBtn.textContent = 'Email me a code';
                }
            };
        }
        
        const resendBtn = this.dialog.querySelector('#cashier-withdraw-code-resend');
        if (resendBtn) {
            resendBtn.onclick = () => sendBtn?.click();
        }
        
        const codeInput = this.dialog.querySelector('#cashier-withdraw-code');
        if (codeInput) {
            codeInput.value = '';
            codeInput.focus();
            codeInput.onkeydown = (e) => {
                if (e.key === 'Enter') this.confirmWithdrawal();
            };
        }
    }

    async confirmWithdrawal() {
        const codeInput = this.dialog.querySelector('#cashier-withdraw-code');
        const code = codeInput?.value.trim();
        
        if (!code || code.length !== 6) {
            this.setWithdrawMessage('Enter the 6-digit code.', 'error');
            return;
        }
        
        const confirmSection = this.dialog.querySelector('#cashier-withdraw-confirm');
        const form = this.dialog.querySelector('#cashier-withdraw-form');
        const submitBtn = this.dialog.querySelector('#cashier-withdraw-submit');
        
        submitBtn.disabled = true;
        submitBtn.textContent = 'Confirming...';
        this.setWithdrawMessage('');
        
        try {
            const { requestJson, authHeaders } = window.AppUtils;
            const response = await requestJson('/api/user/withdraw', {
                method: 'POST',
                headers: authHeaders(),
                body: JSON.stringify({
                    paymentMethod: 'crypto',
                    paymentAddress: this.dialog.querySelector('#cashier-withdraw-address')?.value.trim(),
                    assetCode: this.withdrawState.asset,
                    network: this.withdrawState.network,
                    amount: parseFloat(this.dialog.querySelector('#cashier-withdraw-amount')?.value),
                    destinationTag: this.dialog.querySelector('#cashier-withdraw-tag')?.value.trim() || undefined,
                    code
                })
            });
            
            if (response.success) {
                this.setWithdrawMessage('Withdrawal confirmed and submitted.', 'success');
                if (confirmSection) confirmSection.hidden = true;
                if (form) form.hidden = false;
                if (submitBtn) submitBtn.hidden = false;
                this.resetForms();
                this.switchTab('withdraw');
            } else {
                this.setWithdrawMessage(response.error || 'Confirmation failed.', 'error');
            }
        } catch (err) {
            console.error('Confirmation failed:', err);
            this.setWithdrawMessage('Confirmation failed. Please try again.', 'error');
        } finally {
            submitBtn.disabled = false;
            submitBtn.textContent = 'Withdraw';
        }
    }

    async submitTip() {
        const usernameInput = this.dialog.querySelector('#cashier-tip-username');
        const amountInput = this.dialog.querySelector('#cashier-tip-amount');
        const submitBtn = this.dialog.querySelector('#cashier-tip-submit');
        
        const username = usernameInput?.value.trim();
        const amount = parseFloat(amountInput?.value);
        
        if (!username || isNaN(amount) || amount < 1) {
            this.setTipMessage('Enter a valid username and amount.', 'error');
            return;
        }
        
        submitBtn.disabled = true;
        submitBtn.textContent = 'Sending...';
        this.setTipMessage('');
        
        try {
            const { requestJson, authHeaders } = window.AppUtils;
            const response = await requestJson('/api/user/tip', {
                method: 'POST',
                headers: authHeaders(),
                body: JSON.stringify({ username, amount })
            });
            
            if (response.success) {
                this.setTipMessage('Tip sent successfully!', 'success');
                usernameInput.value = '';
                amountInput.value = '';
                this.dialog.querySelectorAll('.cashier-quick-amount-btn').forEach(b => b.classList.remove('is-active'));
                this.loadTipHistory();
                this.refreshBalance();
            } else {
                this.setTipMessage(response.error || 'Failed to send tip.', 'error');
            }
        } catch (err) {
            console.error('Tip failed:', err);
            this.setTipMessage('Failed to send tip. Please try again.', 'error');
        } finally {
            submitBtn.disabled = false;
            submitBtn.textContent = 'Send tip';
        }
    }

    async syncTipBalance() {
        const accountState = window.accountState;
        const available = accountState.balance;
        const shown = Number.isFinite(available) ? formatBalance(available) : '--';
        const availEl = this.dialog.querySelector('#cashier-tip-available');
        if (availEl) availEl.textContent = `Available: ${shown}`;
        
        const amountInput = this.dialog.querySelector('#cashier-tip-amount');
        const submitBtn = this.dialog.querySelector('#cashier-tip-submit');
        if (amountInput) amountInput.min = '1';
        if (submitBtn) submitBtn.disabled = !Number.isFinite(available) || available < 1;
        
        const hint = this.dialog.querySelector('#cashier-tip-amount-hint');
        if (hint) hint.textContent = `Minimum $1.00. No maximum.`;
        
        // Quick amount buttons
        this.dialog.querySelectorAll('.cashier-quick-amount-btn').forEach(btn => {
            btn.onclick = () => {
                const amount = parseFloat(btn.dataset.amount);
                if (amountInput) {
                    amountInput.value = amount;
                    amountInput.dispatchEvent(new Event('input'));
                }
                this.dialog.querySelectorAll('.cashier-quick-amount-btn').forEach(b => b.classList.remove('is-active'));
                btn.classList.add('is-active');
            };
        });
    }

    loadTipHistory() {
        // Placeholder for tip history loading
        const historyList = this.dialog.querySelector('#cashier-tip-history-list');
        const historyContainer = this.dialog.querySelector('#cashier-tip-history');
        if (!historyList) return;
        
        historyList.innerHTML = '<p class="cashier-field-hint">No tips sent yet.</p>';
        historyContainer.hidden = false;
    }

    async refreshBalance() {
        // Trigger balance refresh
        const refreshBalance = window.refreshBalance;
        if (refreshBalance) refreshBalance();
    }

    resetForms() {
        // Reset deposit form
        const depositForm = this.dialog.querySelector('#cashier-deposit-form');
        if (depositForm) depositForm.reset();
        
        // Reset withdraw form
        const withdrawForm = this.dialog.querySelector('#cashier-withdraw-form');
        if (withdrawForm) withdrawForm.reset();
        
        // Reset tip form
        const tipForm = this.dialog.querySelector('#cashier-tip-form');
        if (tipForm) tipForm.reset();
        
        // Clear messages
        this.clearMessages();
        
        // Hide address sections
        const addrSection = this.dialog.querySelector('#cashier-deposit-address-section');
        if (addrSection) addrSection.hidden = true;
        const qrSection = this.dialog.querySelector('#cashier-deposit-qr');
        if (qrSection) qrSection.hidden = true;
        
        // Reset submit buttons
        const depositSubmit = this.dialog.querySelector('#cashier-deposit-submit');
        if (depositSubmit) depositSubmit.disabled = true;
        
        const withdrawSubmit = this.dialog.querySelector('#cashier-withdraw-submit');
        if (withdrawSubmit) withdrawSubmit.disabled = false;
        
        const tipSubmit = this.dialog.querySelector('#cashier-tip-submit');
        if (tipSubmit) tipSubmit.disabled = false;
        
        // Hide confirm sections
        const withdrawConfirm = this.dialog.querySelector('#cashier-withdraw-confirm');
        if (withdrawConfirm) withdrawConfirm.hidden = true;
        const withdrawSummary = this.dialog.querySelector('#cashier-withdraw-summary');
        if (withdrawSummary) { withdrawSummary.hidden = true; withdrawSummary.innerHTML = ''; }
        
        // Reset state
        this.depositState = { currency: '', network: '', address: '', qrDataUrl: '' };
        this.withdrawState = { asset: '', network: '' };
        this.tipState = { username: '', amount: '' };
    }

    destroy() {
        if (this._handleKeydown) {
            document.removeEventListener('keydown', this._handleKeydown);
        }
    }
}

// Initialize on demand
let cashierModalInstance = null;

async function getCashierModal() {
    if (!cashierModalInstance) {
        cashierModalInstance = new CashierModal();
        await cashierModalInstance.loadInitialData();
    }
    return cashierModalInstance;
}

function openCashier(tab = 'deposit') {
    return getCashierModal().then(modal => modal.open(tab));
}

// Auto-initialize when DOM is ready
if (typeof document !== 'undefined') {
    document.addEventListener('DOMContentLoaded', () => {
        // Prefetch options on app load - use global since script is loaded with defer
        if (window.cashierStore) {
            window.cashierStore.prefetchAll().catch(console.error);
        }
    });
}

// Expose globally
if (typeof window !== 'undefined') {
    window.CashierModal = CashierModal;
    window.getCashierModal = getCashierModal;
    window.openCashier = openCashier;
}