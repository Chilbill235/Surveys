// DarkSelect - Reusable custom dropdown component for the Cashier modal
// Usage: <dark-select id="currency-select" placeholder="Select coin" options="[]"></dark-select>

class DarkSelect extends HTMLElement {
    static get observedAttributes() {
        return ['placeholder', 'disabled', 'value', 'options'];
    }

    constructor() {
        super();
        this.attachShadow({ mode: 'open' });
        this._value = '';
        this._disabled = false;
        this._options = [];
        this._open = false;
        this._focusedIndex = -1;
        this._rendered = false;
    }

    connectedCallback() {
        this.render();
        this.setupEventListeners();
    }

    disconnectedCallback() {
        this.removeEventListeners();
    }

    attributeChangedCallback(name, oldValue, newValue) {
        if (oldValue === newValue) return;
        
        switch (name) {
            case 'placeholder':
                this.renderTrigger();
                break;
            case 'disabled':
                this._disabled = this.hasAttribute('disabled');
                this.renderTrigger();
                break;
            case 'value':
                this._value = newValue || '';
                this.updateSelectedOption();
                this.renderTrigger();
                break;
            case 'options':
                try {
                    this._options = JSON.parse(newValue || '[]');
                } catch {
                    this._options = [];
                }
                this.renderOptions();
                this.updateSelectedOption();
                this.renderTrigger();
                break;
        }
    }

    get value() {
        return this._value;
    }

    set value(val) {
        this._value = val || '';
        this.setAttribute('value', this._value);
        this.updateSelectedOption();
        this.renderTrigger();
    }

    get options() {
        return this._options;
    }

    set options(opts) {
        this._options = Array.isArray(opts) ? opts : [];
        this.setAttribute('options', JSON.stringify(this._options));
        this.renderOptions();
        this.updateSelectedOption();
        this.renderTrigger();
    }

    get disabled() {
        return this._disabled;
    }

    set disabled(val) {
        this._disabled = Boolean(val);
        if (val) this.setAttribute('disabled', '');
        else this.removeAttribute('disabled');
        this.renderTrigger();
    }

    get placeholder() {
        return this.getAttribute('placeholder') || 'Select...';
    }

    set placeholder(val) {
        this.setAttribute('placeholder', val || 'Select...');
        this.renderTrigger();
    }

    setupEventListeners() {
        this._handleTriggerClick = (e) => this.toggle(e);
        this._handleTriggerKeydown = (e) => this.handleTriggerKeydown(e);
        this._handleOptionClick = (e) => this.handleOptionClick(e);
        this._handleOptionKeydown = (e) => this.handleOptionKeydown(e);
        this._handleOutsideClick = (e) => this.handleOutsideClick(e);
        this._handleDocumentKeydown = (e) => this.handleDocumentKeydown(e);

        const trigger = this.shadowRoot.querySelector('.dark-select-trigger');
        if (trigger) {
            trigger.addEventListener('click', this._handleTriggerClick);
            trigger.addEventListener('keydown', this._handleTriggerKeydown);
        }

        const listbox = this.shadowRoot.querySelector('.dark-select-listbox');
        if (listbox) {
            listbox.addEventListener('click', this._handleOptionClick);
            listbox.addEventListener('keydown', this._handleOptionKeydown);
        }

        document.addEventListener('click', this._handleOutsideClick);
        document.addEventListener('keydown', this._handleDocumentKeydown);
    }

    removeEventListeners() {
        const trigger = this.shadowRoot.querySelector('.dark-select-trigger');
        if (trigger) {
            trigger.removeEventListener('click', this._handleTriggerClick);
            trigger.removeEventListener('keydown', this._handleTriggerKeydown);
        }

        const listbox = this.shadowRoot.querySelector('.dark-select-listbox');
        if (listbox) {
            listbox.removeEventListener('click', this._handleOptionClick);
            listbox.removeEventListener('keydown', this._handleOptionKeydown);
        }

        document.removeEventListener('click', this._handleOutsideClick);
        document.removeEventListener('keydown', this._handleDocumentKeydown);
    }

    toggle(e) {
        if (this._disabled) return;
        e.stopPropagation();
        this._open = !this._open;
        this.updateTriggerState();
        this.renderOptions();
        
        if (this._open) {
            this._focusedIndex = this._options.findIndex(o => o.value === this._value);
            if (this._focusedIndex === -1) this._focusedIndex = 0;
            this.scrollToFocused();
        }
    }

    close() {
        this._open = false;
        this._focusedIndex = -1;
        this.updateTriggerState();
        this.renderOptions();
    }

    updateTriggerState() {
        const trigger = this.shadowRoot.querySelector('.dark-select-trigger');
        const chevron = this.shadowRoot.querySelector('.dark-select-chevron');
        if (trigger) {
            trigger.setAttribute('aria-expanded', this._open);
            if (this._open) {
                trigger.classList.add('open');
                trigger.style.borderColor = 'var(--success, #22c55e)';
                trigger.style.boxShadow = '0 0 0 3px color-mix(in srgb, var(--success, #22c55e) 30%, transparent)';
            } else {
                trigger.classList.remove('open');
                trigger.style.borderColor = '';
                trigger.style.boxShadow = '';
            }
        }
        if (chevron) {
            chevron.style.transform = this._open ? 'rotate(180deg)' : '';
            chevron.style.color = this._open ? 'var(--success, #22c55e)' : '';
        }
    }

    render() {
        this.shadowRoot.innerHTML = `
            <style>
                :host {
                    display: inline-block;
                    width: 100%;
                    font-family: inherit;
                }

                .dark-select-trigger {
                    display: flex;
                    align-items: center;
                    justify-content: space-between;
                    width: 100%;
                    min-height: 52px;
                    padding: 0 14px 0 12px;
                    border: 1px solid var(--line-strong, #374151);
                    border-radius: 12px;
                    background: var(--surface-2, #0a1016);
                    color: var(--heading, #fff);
                    font-size: 14px;
                    font-family: inherit;
                    font-weight: 500;
                    cursor: pointer;
                    transition: all 0.15s ease;
                    gap: 10px;
                    box-sizing: border-box;
                }

                .dark-select-trigger:hover:not(:disabled) {
                    border-color: color-mix(in srgb, var(--success, #22c55e) 50%, var(--line, #374151));
                    background: var(--surface-3, #162026);
                }

                .dark-select-trigger:focus {
                    outline: none;
                    border-color: var(--success, #22c55e);
                    box-shadow: 0 0 0 3px color-mix(in srgb, var(--success, #22c55e) 25%, transparent);
                }

                .dark-select-trigger:disabled {
                    background: var(--surface-2, #0a1016);
                    color: var(--muted, #9ca3af);
                    cursor: not-allowed;
                    border-color: var(--line, #374151);
                    opacity: 0.5;
                }

                .dark-select-trigger.open {
                    border-color: var(--success, #22c55e);
                    box-shadow: 0 0 0 3px color-mix(in srgb, var(--success, #22c55e) 25%, transparent);
                }

                .dark-select-trigger-content {
                    display: flex;
                    align-items: center;
                    gap: 10px;
                    flex: 1;
                    min-width: 0;
                    overflow: hidden;
                }

                .dark-select-trigger-icon {
                    width: 28px;
                    height: 28px;
                    flex-shrink: 0;
                    display: flex;
                    align-items: center;
                    justify-content: center;
                    border-radius: 50%;
                }

                .dark-select-icon {
                    width: 28px;
                    height: 28px;
                    border-radius: 50%;
                    display: flex;
                    align-items: center;
                    justify-content: center;
                    flex-shrink: 0;
                    object-fit: cover;
                }

                .dark-select-icon-fallback {
                    width: 28px;
                    height: 28px;
                    border-radius: 50%;
                    display: flex;
                    align-items: center;
                    justify-content: center;
                    flex-shrink: 0;
                    font-size: 12px;
                    font-weight: 800;
                    color: #fff;
                }

                .dark-select-label {
                    font-weight: 700;
                    font-size: 14px;
                    color: var(--heading, #fff);
                    white-space: nowrap;
                    overflow: hidden;
                    text-overflow: ellipsis;
                    letter-spacing: 0.01em;
                }

                .dark-select-placeholder {
                    color: var(--muted, #9ca3af);
                    font-weight: 500;
                }

                .dark-select-chevron {
                    width: 20px;
                    height: 20px;
                    display: flex;
                    align-items: center;
                    justify-content: center;
                    flex-shrink: 0;
                    color: var(--muted, #9ca3af);
                    transition: all 0.15s ease;
                }

                .dark-select-chevron svg {
                    width: 16px;
                    height: 16px;
                    stroke: currentColor;
                }

                .dark-select-trigger.open .dark-select-chevron {
                    transform: rotate(180deg);
                    color: var(--success, #22c55e);
                }

                .dark-select-dropdown {
                    position: absolute;
                    top: 100%;
                    left: 0;
                    right: 0;
                    margin-top: 8px;
                    z-index: 30;
                    background: var(--surface-2, #0a1016);
                    border: 1px solid var(--line, #374151);
                    border-radius: 12px;
                    box-shadow: 0 10px 25px rgba(0,0,0,0.5), 0 0 0 1px rgba(0,0,0,0.3);
                    overflow: hidden;
                    display: none;
                    max-height: 300px;
                    overflow-y: auto;
                }

                .dark-select-dropdown.open {
                    display: block;
                    animation: fadeIn 0.15s ease;
                }

                @keyframes fadeIn {
                    from { opacity: 0; transform: translateY(-4px); }
                    to { opacity: 1; transform: translateY(0); }
                }

                .dark-select-listbox {
                    padding: 4px;
                    list-style: none;
                    margin: 0;
                }

                .dark-select-option {
                    display: flex;
                    align-items: center;
                    gap: 14px;
                    padding: 12px 14px;
                    border-radius: 10px;
                    cursor: pointer;
                    transition: background 0.1s ease;
                    font-size: 14px;
                    font-weight: 500;
                    white-space: nowrap;
                }

                .dark-select-option:hover,
                .dark-select-option.focused {
                    background: var(--surface, #0e1419);
                }

                .dark-select-option.selected {
                    background: color-mix(in srgb, var(--success, #22c55e) 18%, transparent);
                    border: 1px solid color-mix(in srgb, var(--success, #22c55e) 35%, transparent);
                }

                .dark-select-option-icon {
                    width: 20px;
                    height: 20px;
                    border-radius: 50%;
                    display: flex;
                    align-items: center;
                    justify-content: center;
                    flex-shrink: 0;
                    object-fit: cover;
                }

                .dark-select-option-icon-fallback {
                    width: 20px;
                    height: 20px;
                    border-radius: 50%;
                    display: flex;
                    align-items: center;
                    justify-content: center;
                    flex-shrink: 0;
                    font-size: 10px;
                    font-weight: 700;
                    color: #fff;
                }

                .dark-select-option-label {
                    flex: 1;
                    min-width: 0;
                    overflow: hidden;
                    text-overflow: ellipsis;
                    white-space: nowrap;
                    font-weight: 500;
                    color: var(--muted, #9ca3af);
                }

                .dark-select-option.selected .dark-select-option-label {
                    color: var(--success, #22c55e);
                    font-weight: 600;
                }

                .dark-select-checkmark {
                    width: 20px;
                    height: 20px;
                    display: flex;
                    align-items: center;
                    justify-content: center;
                    color: var(--success, #22c55e);
                    flex-shrink: 0;
                }

                .dark-select-checkmark svg {
                    width: 16px;
                    height: 16px;
                    stroke: currentColor;
                }

                .dark-select-empty {
                    padding: 16px;
                    text-align: center;
                    color: var(--muted, #9ca3af);
                    font-size: 13px;
                }

                /* Scrollbar styling */
                .dark-select-dropdown::-webkit-scrollbar {
                    width: 6px;
                }
                .dark-select-dropdown::-webkit-scrollbar-track {
                    background: transparent;
                }
                .dark-select-dropdown::-webkit-scrollbar-thumb {
                    background: var(--line, #374151);
                    border-radius: 3px;
                }
                .dark-select-dropdown::-webkit-scrollbar-thumb:hover {
                    background: var(--muted, #9ca3af);
                }
            </style>

            <div class="dark-select-wrapper" style="position: relative; width: 100%;">
                <button 
                    type="button" 
                    class="dark-select-trigger" 
                    aria-haspopup="listbox"
                    aria-expanded="false"
                    aria-label="${this.placeholder}"
                    tabindex="${this._disabled ? -1 : 0}"
                    ${this._disabled ? 'disabled' : ''}
                >
                    <div class="dark-select-trigger-content">
                        <div class="dark-select-trigger-icon"></div>
                        <span class="dark-select-trigger-label"></span>
                    </div>
                    <span class="dark-select-chevron" aria-hidden="true">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                            <polyline points="6 9 12 15 18 9"></polyline>
                        </svg>
                    </span>
                </button>
                <div class="dark-select-dropdown" role="listbox" aria-label="${this.placeholder}">
                    <ul class="dark-select-listbox"></ul>
                </div>
            </div>
        `;

        this._rendered = true;
        this.renderTrigger();
        this.renderOptions();
    }

    renderTrigger() {
        if (!this._rendered) return;

        const trigger = this.shadowRoot.querySelector('.dark-select-trigger');
        const iconContainer = this.shadowRoot.querySelector('.dark-select-trigger-icon');
        const labelEl = this.shadowRoot.querySelector('.dark-select-trigger-label');
        const chevron = this.shadowRoot.querySelector('.dark-select-chevron');

        if (!trigger || !iconContainer || !labelEl) return;

        // Update disabled state
        if (this._disabled) {
            trigger.setAttribute('disabled', '');
            trigger.setAttribute('tabindex', '-1');
        } else {
            trigger.removeAttribute('disabled');
            trigger.setAttribute('tabindex', '0');
        }

        // Update chevron
        if (this._open) {
            chevron.style.transform = 'rotate(180deg)';
            chevron.style.color = 'var(--success, #22c55e)';
            trigger.classList.add('open');
        } else {
            chevron.style.transform = '';
            chevron.style.color = '';
            trigger.classList.remove('open');
        }

        // Find selected option
        const selectedOption = this._options.find(o => o.value === this._value);
        
        if (selectedOption) {
            labelEl.textContent = selectedOption.label || selectedOption.value;
            labelEl.classList.remove('dark-select-placeholder');
            labelEl.classList.add('dark-select-label');
            
            // Render icon
            iconContainer.innerHTML = '';
            if (selectedOption.icon) {
                const img = document.createElement('img');
                img.src = selectedOption.icon;
                img.alt = '';
                img.className = 'dark-select-icon';
                img.loading = 'lazy';
                img.onerror = () => {
                    img.style.display = 'none';
                    this.renderFallbackIcon(iconContainer, selectedOption);
                };
                iconContainer.appendChild(img);
            } else if (selectedOption.iconFallback) {
                this.renderFallbackIcon(iconContainer, selectedOption);
            }
        } else {
            labelEl.textContent = this.placeholder;
            labelEl.classList.remove('dark-select-label');
            labelEl.classList.add('dark-select-placeholder');
            iconContainer.innerHTML = '';
        }
    }

    renderFallbackIcon(container, option) {
        const color = option.color || this.getDeterministicColor(option.value);
        const text = option.monogram || option.value.slice(0, 3).toUpperCase();
        
        const div = document.createElement('div');
        div.className = 'dark-select-icon-fallback dark-select-trigger-icon';
        div.style.cssText = `
            width: 20px;
            height: 20px;
            border-radius: 50%;
            display: flex;
            align-items: center;
            justify-content: center;
            flex-shrink: 0;
            font-size: 10px;
            font-weight: 700;
            color: #fff;
            background: ${color};
        `;
        div.textContent = text;
        container.appendChild(div);
    }

    getDeterministicColor(str) {
        let hash = 0;
        for (let i = 0; i < str.length; i++) {
            hash = str.charCodeAt(i) + ((hash << 5) - hash);
        }
        
        const colors = [
            '#F7931A', '#627EEA', '#BFBBBB', '#8DC351', '#9945FF',
            '#C2A633', '#23292F', '#0033AD', '#E84142', '#F3BA2F',
            '#E6007A', '#8247E5', '#0088CC', '#FF0000', '#2775CA',
            '#26A17B', '#8DC351', '#FF0000', '#0055AA'
        ];
        
        return colors[Math.abs(hash) % colors.length];
    }

    renderOptions() {
        if (!this._rendered) return;

        const listbox = this.shadowRoot.querySelector('.dark-select-listbox');
        const dropdown = this.shadowRoot.querySelector('.dark-select-dropdown');
        
        if (!listbox || !dropdown) return;

        // Update dropdown visibility
        if (this._open && this._options.length > 0) {
            dropdown.classList.add('open');
        } else {
            dropdown.classList.remove('open');
        }

        if (this._options.length === 0) {
            listbox.innerHTML = '<li class="dark-select-empty">No options available</li>';
            return;
        }

        listbox.innerHTML = this._options.map((option, index) => {
            const isSelected = option.value === this._value;
            const isFocused = index === this._focusedIndex;
            
            let iconHtml = '';
            if (option.icon) {
                iconHtml = `<img src="${option.icon}" alt="" class="dark-select-option-icon" onerror="this.style.display='none'; this.nextElementSibling?.style.setProperty('display', 'flex', 'important');"><div class="dark-select-option-icon-fallback" style="display:none; width:20px;height:20px;border-radius:50%;display:flex;align-items:center;justify-content:center;flex-shrink:0;font-size:10px;font-weight:700;color:#fff;background:${option.color || this.getDeterministicColor(option.value)};">${option.monogram || option.value.slice(0,3).toUpperCase()}</div>`;
            } else if (option.iconFallback) {
                const color = option.color || this.getDeterministicColor(option.value);
                const text = option.monogram || option.value.slice(0,3).toUpperCase();
                iconHtml = `<div class="dark-select-option-icon-fallback" style="width:20px;height:20px;border-radius:50%;display:flex;align-items:center;justify-content:center;flex-shrink:0;font-size:10px;font-weight:700;color:#fff;background:${option.color || this.getDeterministicColor(option.value)};">${option.monogram || option.value.slice(0,3).toUpperCase()}</div>`;
            } else {
                const color = this.getDeterministicColor(option.value);
                const text = option.value.slice(0,3).toUpperCase();
                iconHtml = `<div class="dark-select-option-icon-fallback" style="width:20px;height:20px;border-radius:50%;display:flex;align-items:center;justify-content:center;flex-shrink:0;font-size:10px;font-weight:700;color:#fff;background:${color};">${option.value.slice(0,3).toUpperCase()}</div>`;
            }

            return `
                <li 
                    class="dark-select-option ${isSelected ? 'selected' : ''} ${isFocused ? 'focused' : ''}"
                    role="option"
                    aria-selected="${isSelected}"
                    data-value="${option.value}"
                    data-index="${index}"
                    tabindex="-1"
                >
                    ${iconHtml}
                    <span class="dark-select-option-label">${option.label || option.value}</span>
                    ${isSelected ? '<span class="dark-select-checkmark" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="20 6 9 17 4 12"></polyline></svg></span>' : ''}
                </li>
            `;
        }).join('');

        // Scroll focused option into view
        if (this._open && this._focusedIndex >= 0) {
            this.scrollToFocused();
        }
    }

    scrollToFocused() {
        const option = this.shadowRoot.querySelector(`.dark-select-option.focused`);
        if (option) {
            option.scrollIntoView({ block: 'nearest' });
        }
    }

    handleOptionClick(e) {
        const option = e.target.closest('.dark-select-option');
        if (!option) return;
        
        const value = option.dataset.value;
        this.selectOption(value);
    }

    handleOptionKeydown(e) {
        const option = e.target.closest('.dark-select-option');
        if (!option) return;

        const index = parseInt(option.dataset.index, 10);
        
        switch (e.key) {
            case 'ArrowDown':
                e.preventDefault();
                this.focusNext(index);
                break;
            case 'ArrowUp':
                e.preventDefault();
                this.focusPrev(index);
                break;
            case 'Enter':
            case ' ':
                e.preventDefault();
                this.selectOption(option.dataset.value);
                break;
            case 'Escape':
                e.preventDefault();
                this.close();
                this.focusTrigger();
                break;
        }
    }

    focusNext(currentIndex) {
        const nextIndex = Math.min(currentIndex + 1, this._options.length - 1);
        this._focusedIndex = nextIndex;
        this.renderOptions();
    }

    focusPrev(currentIndex) {
        const prevIndex = Math.max(currentIndex - 1, 0);
        this._focusedIndex = prevIndex;
        this.renderOptions();
    }

    selectOption(value) {
        this._value = value;
        this.setAttribute('value', value);
        this.updateSelectedOption();
        this.renderTrigger();
        this.close();
        
        // Dispatch change event
        this.dispatchEvent(new CustomEvent('change', {
            detail: { value },
            bubbles: true,
            composed: true
        }));
    }

    updateSelectedOption() {
        const options = this.shadowRoot.querySelectorAll('.dark-select-option');
        options.forEach(opt => {
            const isSelected = opt.dataset.value === this._value;
            opt.classList.toggle('selected', isSelected);
            opt.setAttribute('aria-selected', isSelected);
            
            const checkmark = opt.querySelector('.dark-select-checkmark');
            if (checkmark) {
                checkmark.style.display = isSelected ? 'flex' : 'none';
            }
            
            const label = opt.querySelector('.dark-select-option-label');
            if (label) {
                label.style.color = isSelected ? 'var(--success, #22c55e)' : 'var(--muted, #9ca3af)';
                label.style.fontWeight = isSelected ? '600' : '500';
            }
        });
    }

    handleOutsideClick(e) {
        if (!this._open) return;
        if (!this.contains(e.target) && !this.shadowRoot.contains(e.target)) {
            this.close();
        }
    }

    handleDocumentKeydown(e) {
        if (!this._open) return;
        
        if (e.key === 'Escape') {
            this.close();
            this.focusTrigger();
        }
    }

    handleTriggerKeydown(e) {
        if (this._disabled) return;
        
        switch (e.key) {
            case 'ArrowDown':
            case ' ':
                e.preventDefault();
                if (!this._open) {
                    this.toggle(e);
                } else {
                    this._focusedIndex = 0;
                    this.renderOptions();
                }
                break;
            case 'ArrowUp':
                e.preventDefault();
                if (!this._open) {
                    this.toggle(e);
                } else {
                    this._focusedIndex = this._options.length - 1;
                    this.renderOptions();
                }
                break;
            case 'Escape':
                this.close();
                break;
            case 'Enter':
                if (this._open) {
                    e.preventDefault();
                    if (this._focusedIndex >= 0) {
                        this.selectOption(this._options[this._focusedIndex].value);
                    }
                } else {
                    this.toggle(e);
                }
                break;
        }
    }

    focusTrigger() {
        const trigger = this.shadowRoot.querySelector('.dark-select-trigger');
        if (trigger) trigger.focus();
    }
}

if (!customElements.get('dark-select')) {
    customElements.define('dark-select', DarkSelect);
}

// Export for module usage
if (typeof module !== 'undefined' && module.exports) {
    module.exports = DarkSelect;
}