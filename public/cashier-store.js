// CashierStore - Shared client store for Cashier modal options with prefetching

class CashierStore {
    constructor() {
        this._depositOptions = null;
        this._withdrawalOptions = null;
        this._depositPromise = null;
        this._withdrawalPromise = null;
        this._listeners = new Set();
        this._initialized = false;
    }

    // Subscribe to store changes
    subscribe(listener) {
        this._listeners.add(listener);
        return () => this._listeners.delete(listener);
    }

    _notify() {
        this._listeners.forEach(fn => fn(this.getState()));
    }

    getState() {
        return {
            depositOptions: this._depositOptions,
            withdrawalOptions: this._withdrawalOptions,
            depositLoading: this._depositPromise !== null && this._depositOptions === null,
            withdrawalLoading: this._withdrawalPromise !== null && this._withdrawalOptions === null,
        };
    }

    // Prefetch deposit options (call on app startup)
    async prefetchDepositOptions() {
        if (this._depositOptions || this._depositPromise) {
            return this._depositPromise;
        }

        this._depositPromise = this._fetchDepositOptions();
        try {
            this._depositOptions = await this._depositPromise;
            this._notify();
        } catch (err) {
            console.error('Failed to prefetch deposit options:', err);
            this._depositOptions = { cryptoCurrencies: [], minimums: {}, maximums: {}, cryptoAvailable: false };
        } finally {
            this._depositPromise = null;
            this._notify();
        }
        return this._depositOptions;
    }

    // Prefetch withdrawal options (call on app startup)
    async prefetchWithdrawalOptions() {
        if (this._withdrawalOptions || this._withdrawalPromise) {
            return this._withdrawalPromise;
        }

        this._withdrawalPromise = this._fetchWithdrawalOptions();
        try {
            this._withdrawalOptions = await this._withdrawalPromise;
            this._notify();
        } catch (err) {
            console.error('Failed to prefetch withdrawal options:', err);
            this._withdrawalOptions = { assets: [], minimumUsd: 1, maximumUsd: 10000 };
        } finally {
            this._withdrawalPromise = null;
            this._notify();
        }
        return this._withdrawalOptions;
    }

    // Prefetch both (call on app startup)
    async prefetchAll() {
        await Promise.all([
            this.prefetchDepositOptions(),
            this.prefetchWithdrawalOptions()
        ]);
        this._initialized = true;
    }

    // Get deposit options (waits for prefetch if needed)
    async getDepositOptions() {
        if (!this._depositOptions && !this._depositPromise) {
            await this.prefetchDepositOptions();
        } else if (this._depositPromise) {
            await this._depositPromise;
        }
        return this._depositOptions;
    }

    // Get withdrawal options (waits for prefetch if needed)
    async getWithdrawalOptions() {
        if (!this._withdrawalOptions && !this._withdrawalPromise) {
            await this.prefetchWithdrawalOptions();
        } else if (this._withdrawalPromise) {
            await this._withdrawalPromise;
        }
        return this._withdrawalOptions;
    }

    // Force refresh
    async refreshDepositOptions() {
        this._depositOptions = null;
        this._depositPromise = null;
        return this.prefetchDepositOptions();
    }

    async refreshWithdrawalOptions() {
        this._withdrawalOptions = null;
        this._withdrawalPromise = null;
        return this.prefetchWithdrawalOptions();
    }

    // Private fetch methods
    async _fetchDepositOptions() {
        // app.js is a classic script, not a module: `requestJson` and `authHeaders` are globals
        // there, not exports. Importing it as a module would run it a second time in a separate
        // realm and still find nothing to destructure.
        const requestJson = _cashierRequestJson();
        const headers = _cashierAuthHeaders();
        const response = await requestJson('/api/user/payment-options', { headers });
        
        return {
            cryptoCurrencies: response.cryptoCurrencies || [],
            minimums: response.minimums || {},
            maximums: response.maximums || {},
            cryptoAvailable: response.cryptoAvailable !== false,
            appMinimumUsd: response.appMinimumUsd || response.minimumUsd || 1,
            appMaximumUsd: response.appMaximumUsd || response.maximumUsd || 5000,
            minimums: response.minimums || {},
            maximums: response.maximums || {},
        };
    }

    async _fetchWithdrawalOptions() {
        const requestJson = _cashierRequestJson();
        const headers = _cashierAuthHeaders();
        const response = await requestJson('/api/user/withdrawal-options', { headers });
        
        return {
            assets: response.assets || [],
            minimumUsd: response.minimumUsd || 1,
            maximumUsd: response.maximumUsd || 10000,
            minimums: response.minimums || {},
            maximums: response.maximums || {},
            fees: response.fees || {},
        };
    }
}

/** `requestJson` from app.js when it is loaded; a minimal fetch wrapper otherwise. */
function _cashierRequestJson() {
    const globalScope = typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : {});
    if (typeof globalScope.requestJson === 'function') return globalScope.requestJson;
    if (typeof requestJson === 'function') return requestJson;
    return async (url, options = {}) => {
        const response = await fetch(url, options);
        if (!response.ok) throw new Error(`Request failed: ${response.status}`);
        return response.json();
    };
}

/** `authHeaders` from app.js when it is loaded; no headers otherwise. */
function _cashierAuthHeaders() {
    const globalScope = typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : {});
    if (typeof globalScope.authHeaders === 'function') return globalScope.authHeaders();
    if (typeof authHeaders === 'function') return authHeaders();
    return {};
}

// Singleton instance
const cashierStore = new CashierStore();

// Export for module usage
if (typeof module !== 'undefined' && module.exports) {
    module.exports = { cashierStore, CashierStore };
}

// Also expose globally for non-module usage
if (typeof window !== 'undefined') {
    window.cashierStore = cashierStore;
}