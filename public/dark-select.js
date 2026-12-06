// DarkSelect - the cashier's coin and network picker.
//
// A native <select> cannot show a coin's artwork next to its name, and the first version of this
// component could not show the artwork either: it drew 20px monograms and placed its list inside
// the dialog's scroll box, so the last options were clipped by the dialog edge. This version is a
// real combobox -- searchable, keyboard-driven, and positioned in the viewport rather than inside
// the scroller -- so a list can extend past the dialog without being cut off.
//
// Usage: <dark-select id="currency-select" placeholder="Select coin" options="[]"></dark-select>
// Options are objects: { value, label, description, badge, icon, iconFallback, color, monogram,
// disabled }. `icon` is a URL to the real brand mark; the monogram is only a fallback.

class DarkSelect extends HTMLElement {
    static get observedAttributes() {
        return ['placeholder', 'disabled', 'value', 'options', 'searchable'];
    }

    constructor() {
        super();
        this.attachShadow({ mode: 'open' });
        this._value = '';
        this._disabled = false;
        this._options = [];
        this._open = false;
        this._filter = '';
        this._focusedIndex = -1;
        this._rendered = false;
        this._searchEnabled = false;
        this._positionFrame = 0;
    }

    connectedCallback() {
        if (!this._rendered) this.render();
        this.bindEvents();
    }

    disconnectedCallback() {
        this.unbindEvents();
    }

    attributeChangedCallback(name, oldValue, newValue) {
        if (oldValue === newValue) return;
        switch (name) {
            case 'placeholder':
                this.renderTrigger();
                break;
            case 'disabled':
                this._disabled = this.hasAttribute('disabled');
                if (this._disabled && this._open) this.close();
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
                if (!Array.isArray(this._options)) this._options = [];
                if (this._value && !this._options.some((option) => option.value === this._value)) {
                    this._value = '';
                    if (this.hasAttribute('value')) this.removeAttribute('value');
                }
                if (this._rendered) {
                    this.renderOptions();
                    this.renderTrigger();
                }
                break;
            case 'searchable':
                this.renderTrigger();
                break;
        }
    }

    get value() {
        return this._value;
    }

    set value(val) {
        this._value = val == null ? '' : String(val);
        if (this._value) this.setAttribute('value', this._value);
        else this.removeAttribute('value');
        this.updateSelectedOption();
        this.renderTrigger();
    }

    get options() {
        return this._options;
    }

    set options(opts) {
        this._options = Array.isArray(opts) ? opts : [];
        this.setAttribute('options', JSON.stringify(this._options));
        if (this._rendered) {
            this.renderOptions();
            this.updateSelectedOption();
            this.renderTrigger();
        }
    }

    get disabled() {
        return this._disabled;
    }

    set disabled(val) {
        this._disabled = Boolean(val);
        if (val) this.setAttribute('disabled', '');
        else this.removeAttribute('disabled');
        if (this._disabled && this._open) this.close();
        this.renderTrigger();
    }

    get placeholder() {
        return this.getAttribute('placeholder') || 'Select...';
    }

    set placeholder(val) {
        this.setAttribute('placeholder', val || 'Select...');
        this.renderTrigger();
    }

    get searchable() {
        const attr = this.getAttribute('searchable');
        if (attr === 'false') return false;
        if (attr === 'true') return true;
        return this._options.length > 6;
    }

    set searchable(val) {
        if (val === 'auto') this.removeAttribute('searchable');
        else this.setAttribute('searchable', val ? 'true' : 'false');
    }

    /** Options matching the current search text. */
    filteredOptions() {
        const query = this._filter.trim().toLowerCase();
        if (!query) return this._options;
        return this._options.filter((option) => {
            const haystack = [
                option.label,
                option.value,
                option.description,
                option.badge,
                option.monogram
            ];
            return haystack.some((value) => String(value || '').toLowerCase().includes(query));
        });
    }

    render() {
        this.shadowRoot.innerHTML = `
            <style>
                :host {
                    display: block;
                    width: 100%;
                    font-family: inherit;
                    color-scheme: dark;
                }

                *, *::before, *::after { box-sizing: border-box; }

                .ds-root { position: relative; width: 100%; }

                .ds-trigger {
                    display: flex;
                    align-items: center;
                    gap: 12px;
                    width: 100%;
                    min-height: 64px;
                    padding: 10px 12px;
                    border: 1px solid var(--cashier-line-strong, #263a43);
                    border-radius: 14px;
                    background:
                        linear-gradient(180deg, var(--cashier-surface-3, #162026), var(--cashier-surface-2, #11191c));
                    color: var(--cashier-text, #eaf4f1);
                    font: inherit;
                    text-align: left;
                    cursor: pointer;
                    box-shadow: inset 0 1px 0 rgb(255 255 255 / 0.035);
                    transition: border-color 0.16s ease, box-shadow 0.16s ease, background 0.16s ease;
                }

                .ds-trigger:hover:not(:disabled) {
                    border-color: color-mix(in srgb, var(--cashier-emerald, #10b981) 45%, var(--cashier-line-strong, #263a43));
                    background:
                        linear-gradient(180deg, var(--cashier-surface-3, #162026), var(--cashier-surface, #0b1012));
                }

                .ds-trigger:focus-visible {
                    outline: none;
                    border-color: var(--cashier-emerald, #10b981);
                    box-shadow: 0 0 0 4px color-mix(in srgb, var(--cashier-emerald, #10b981) 22%, transparent);
                }

                .ds-trigger.is-open {
                    border-color: var(--cashier-emerald, #10b981);
                    box-shadow:
                        0 0 0 4px color-mix(in srgb, var(--cashier-emerald, #10b981) 18%, transparent),
                        inset 0 1px 0 rgb(255 255 255 / 0.04);
                }

                .ds-trigger:disabled {
                    opacity: 0.55;
                    cursor: not-allowed;
                    border-color: var(--cashier-line, #1b282f);
                }

                .ds-icon {
                    display: grid;
                    place-items: center;
                    flex: none;
                    overflow: hidden;
                    border-radius: 50%;
                    background: var(--cashier-surface, #0b1012);
                    box-shadow: inset 0 0 0 1px rgb(255 255 255 / 0.06);
                }

                .ds-icon-lg { width: 40px; height: 40px; }
                .ds-icon-md { width: 36px; height: 36px; }

                .ds-icon img {
                    display: block;
                    width: 100%;
                    height: 100%;
                    object-fit: cover;
                }

                .ds-icon svg {
                    width: 21px;
                    height: 21px;
                    color: var(--cashier-muted, #7e9592);
                }

                .ds-icon-mono {
                    display: grid;
                    place-items: center;
                    width: 100%;
                    height: 100%;
                    color: #fff;
                    font-size: 11px;
                    font-weight: 800;
                    letter-spacing: 0.02em;
                }

                .ds-trigger-copy {
                    display: flex;
                    flex: 1;
                    min-width: 0;
                    flex-direction: column;
                    gap: 2px;
                }

                .ds-trigger-label {
                    overflow: hidden;
                    color: var(--cashier-text, #eaf4f1);
                    font-size: 14px;
                    font-weight: 700;
                    line-height: 1.25;
                    text-overflow: ellipsis;
                    white-space: nowrap;
                }

                .ds-trigger.is-placeholder .ds-trigger-label {
                    color: var(--cashier-text-soft, #b6c9c6);
                    font-weight: 600;
                }

                .ds-trigger-sub {
                    overflow: hidden;
                    color: var(--cashier-muted, #7e9592);
                    font-size: 11px;
                    font-weight: 600;
                    letter-spacing: 0.06em;
                    line-height: 1.3;
                    text-overflow: ellipsis;
                    text-transform: uppercase;
                    white-space: nowrap;
                }

                .ds-trigger.is-placeholder .ds-trigger-sub {
                    font-weight: 500;
                    letter-spacing: 0.01em;
                    text-transform: none;
                }

                .ds-chevron {
                    display: grid;
                    place-items: center;
                    flex: none;
                    width: 28px;
                    height: 28px;
                    border: 1px solid var(--cashier-line, #1b282f);
                    border-radius: 50%;
                    background: color-mix(in srgb, var(--cashier-surface, #0b1012) 70%, transparent);
                    color: var(--cashier-muted, #7e9592);
                    transition: transform 0.16s ease, color 0.16s ease, border-color 0.16s ease;
                }

                .ds-chevron svg { width: 14px; height: 14px; }

                .ds-trigger.is-open .ds-chevron {
                    transform: rotate(180deg);
                    border-color: color-mix(in srgb, var(--cashier-emerald, #10b981) 45%, var(--cashier-line, #1b282f));
                    color: var(--cashier-emerald, #10b981);
                }

                .ds-popover {
                    position: fixed;
                    /* The list is shown as a manual popover, so it lives in the top layer.
                     * Inset and margin are reset because the user agent gives every popover
                     * "inset: 0; margin: auto", which would fight the coordinates position()
                     * writes and centre the list instead of anchoring it to its control. */
                    inset: auto;
                    margin: 0;
                    z-index: 2147483640;
                    display: flex;
                    flex-direction: column;
                    min-height: 0;
                    padding: 6px;
                    overflow: hidden;
                    border: 1px solid var(--cashier-line-strong, #263a43);
                    border-radius: 16px;
                    background:
                        linear-gradient(180deg, #151f23, var(--cashier-surface, #0b1012));
                    box-shadow:
                        0 24px 60px rgb(0 0 0 / 0.62),
                        0 0 0 1px rgb(0 0 0 / 0.45);
                }

                .ds-popover[hidden] { display: none; }
                .ds-popover.is-open { animation: ds-pop 0.15s ease-out; }
                .ds-popover.is-up { transform-origin: bottom center; }

                @keyframes ds-pop {
                    from { opacity: 0; transform: translateY(-5px) scale(0.985); }
                    to { opacity: 1; transform: none; }
                }

                .ds-head {
                    display: flex;
                    align-items: center;
                    justify-content: space-between;
                    gap: 10px;
                    padding: 8px 10px 7px;
                    color: var(--cashier-muted, #7e9592);
                    font-size: 10px;
                    font-weight: 800;
                    letter-spacing: 0.1em;
                    text-transform: uppercase;
                }

                .ds-count {
                    padding: 2px 8px;
                    border: 1px solid var(--cashier-line, #1b282f);
                    border-radius: 999px;
                    background: var(--cashier-surface-2, #11191c);
                    color: var(--cashier-text-soft, #b6c9c6);
                    font-size: 10px;
                    font-weight: 700;
                    letter-spacing: 0.03em;
                    text-transform: none;
                }

                .ds-search-wrap {
                    position: relative;
                    padding: 2px 4px 7px;
                }

                .ds-search-wrap[hidden] { display: none; }

                .ds-search-icon {
                    position: absolute;
                    top: 50%;
                    left: 17px;
                    width: 15px;
                    height: 15px;
                    color: var(--cashier-muted, #7e9592);
                    pointer-events: none;
                    transform: translateY(-42%);
                }

                .ds-search {
                    width: 100%;
                    height: 38px;
                    padding: 0 12px 0 37px;
                    border: 1px solid var(--cashier-line, #1b282f);
                    border-radius: 10px;
                    background: var(--cashier-surface, #0b1012);
                    color: var(--cashier-text, #eaf4f1);
                    font: inherit;
                    font-size: 13px;
                }

                .ds-search::placeholder { color: var(--cashier-muted, #7e9592); }

                .ds-search:focus {
                    outline: none;
                    border-color: var(--cashier-emerald, #10b981);
                    box-shadow: 0 0 0 3px color-mix(in srgb, var(--cashier-emerald, #10b981) 20%, transparent);
                }

                .ds-listbox {
                    min-height: 0;
                    margin: 0;
                    padding: 2px;
                    overflow-y: auto;
                    overscroll-behavior: contain;
                    list-style: none;
                    scrollbar-color: var(--cashier-line-strong, #263a43) transparent;
                    scrollbar-width: thin;
                }

                .ds-listbox:focus { outline: none; }
                .ds-listbox[hidden] { display: none; }

                .ds-listbox::-webkit-scrollbar { width: 6px; }
                .ds-listbox::-webkit-scrollbar-track { background: transparent; }
                .ds-listbox::-webkit-scrollbar-thumb {
                    border-radius: 3px;
                    background: var(--cashier-line-strong, #263a43);
                }

                .ds-option {
                    display: flex;
                    align-items: center;
                    gap: 11px;
                    padding: 9px 10px;
                    border: 1px solid transparent;
                    border-radius: 11px;
                    cursor: pointer;
                    transition: background 0.12s ease, border-color 0.12s ease;
                }

                .ds-option + .ds-option { margin-top: 2px; }

                .ds-option.is-focused { background: var(--cashier-surface-3, #162026); }

                .ds-option.is-selected {
                    border-color: color-mix(in srgb, var(--cashier-emerald, #10b981) 32%, transparent);
                    background:
                        linear-gradient(90deg, color-mix(in srgb, var(--cashier-emerald, #10b981) 15%, transparent), transparent 75%);
                }

                .ds-option.is-disabled {
                    opacity: 0.4;
                    cursor: not-allowed;
                }

                .ds-option-copy {
                    display: flex;
                    flex: 1;
                    min-width: 0;
                    flex-direction: column;
                    gap: 1px;
                }

                .ds-option-label {
                    overflow: hidden;
                    color: var(--cashier-text, #eaf4f1);
                    font-size: 13.5px;
                    font-weight: 600;
                    line-height: 1.3;
                    text-overflow: ellipsis;
                    white-space: nowrap;
                }

                .ds-option.is-selected .ds-option-label {
                    color: var(--cashier-emerald, #10b981);
                    font-weight: 700;
                }

                .ds-option-sub {
                    overflow: hidden;
                    color: var(--cashier-muted, #7e9592);
                    font-size: 11px;
                    font-weight: 500;
                    line-height: 1.3;
                    text-overflow: ellipsis;
                    white-space: nowrap;
                }

                .ds-option-badge {
                    flex: none;
                    padding: 3px 7px;
                    border: 1px solid var(--cashier-line, #1b282f);
                    border-radius: 999px;
                    background: var(--cashier-surface, #0b1012);
                    color: var(--cashier-text-soft, #b6c9c6);
                    font-size: 9.5px;
                    font-weight: 700;
                    letter-spacing: 0.04em;
                    text-transform: uppercase;
                    white-space: nowrap;
                }

                .ds-check {
                    display: grid;
                    place-items: center;
                    flex: none;
                    width: 18px;
                    height: 18px;
                    border-radius: 50%;
                    background: var(--cashier-emerald, #10b981);
                    color: #03130d;
                }

                .ds-check svg { width: 11px; height: 11px; }

                .ds-empty {
                    padding: 20px 12px;
                    color: var(--cashier-muted, #7e9592);
                    font-size: 12.5px;
                    line-height: 1.5;
                    text-align: center;
                }

                .ds-empty[hidden] { display: none; }

                .ds-foot {
                    display: flex;
                    justify-content: space-between;
                    gap: 10px;
                    margin-top: 4px;
                    padding: 8px 10px 3px;
                    border-top: 1px solid var(--cashier-line, #1b282f);
                    color: var(--cashier-muted, #7e9592);
                    font-size: 10px;
                    letter-spacing: 0.02em;
                }

                .ds-foot kbd {
                    padding: 1px 5px;
                    border: 1px solid var(--cashier-line, #1b282f);
                    border-radius: 4px;
                    background: var(--cashier-surface-2, #11191c);
                    color: var(--cashier-text-soft, #b6c9c6);
                    font: inherit;
                    font-size: 9.5px;
                }

                @media (prefers-reduced-motion: reduce) {
                    .ds-popover.is-open { animation: none; }
                    .ds-trigger, .ds-chevron, .ds-option { transition: none; }
                }
            </style>

            <div class="ds-root">
                <button type="button" class="ds-trigger is-placeholder"
                    role="combobox" aria-haspopup="listbox" aria-expanded="false" aria-controls="ds-listbox">
                    <span class="ds-icon ds-icon-lg ds-trigger-icon" aria-hidden="true"></span>
                    <span class="ds-trigger-copy">
                        <span class="ds-trigger-label"></span>
                        <span class="ds-trigger-sub"></span>
                    </span>
                    <span class="ds-chevron" aria-hidden="true">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"
                            stroke-linecap="round" stroke-linejoin="round">
                            <polyline points="6 9 12 15 18 9"></polyline>
                        </svg>
                    </span>
                </button>

                <div class="ds-popover" popover="manual" hidden>
                    <div class="ds-head">
                        <span class="ds-head-title"></span>
                        <span class="ds-count"></span>
                    </div>
                    <div class="ds-search-wrap" hidden>
                        <svg class="ds-search-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                            stroke-width="2" stroke-linecap="round" aria-hidden="true">
                            <circle cx="11" cy="11" r="7"></circle>
                            <line x1="16.5" y1="16.5" x2="21" y2="21"></line>
                        </svg>
                        <input class="ds-search" type="text" autocomplete="off" spellcheck="false"
                            aria-label="Search options">
                    </div>
                    <ul class="ds-listbox" id="ds-listbox" role="listbox" tabindex="-1"></ul>
                    <div class="ds-empty" hidden></div>
                    <div class="ds-foot">
                        <span><kbd>↑</kbd> <kbd>↓</kbd> to browse</span>
                        <span><kbd>Esc</kbd> to close</span>
                    </div>
                </div>
            </div>
        `;

        this._trigger = this.shadowRoot.querySelector('.ds-trigger');
        this._triggerIcon = this.shadowRoot.querySelector('.ds-trigger-icon');
        this._triggerLabel = this.shadowRoot.querySelector('.ds-trigger-label');
        this._triggerSub = this.shadowRoot.querySelector('.ds-trigger-sub');
        this._popover = this.shadowRoot.querySelector('.ds-popover');
        this._headTitle = this.shadowRoot.querySelector('.ds-head-title');
        this._count = this.shadowRoot.querySelector('.ds-count');
        this._searchWrap = this.shadowRoot.querySelector('.ds-search-wrap');
        this._search = this.shadowRoot.querySelector('.ds-search');
        this._list = this.shadowRoot.querySelector('.ds-listbox');
        this._empty = this.shadowRoot.querySelector('.ds-empty');

        this._rendered = true;
        this.renderTrigger();
        this.renderOptions();
    }

    bindEvents() {
        this._onTriggerClick = (event) => {
            event.stopPropagation();
            this.toggle();
        };
        this._onTriggerKeydown = (event) => this.handleTriggerKeydown(event);
        this._onSearchInput = () => {
            this._filter = this._search.value;
            this._focusedIndex = this.filteredOptions().length ? 0 : -1;
            this.renderOptions();
        };
        this._onSearchKeydown = (event) => this.handleSearchKeydown(event);
        this._onListKeydown = (event) => this.handleListKeydown(event);
        this._onOutsidePointer = (event) => {
            if (!this._open) return;
            if (!event.composedPath().includes(this)) this.close();
        };
        this._onDocumentKeydown = (event) => {
            if (this._open && event.key === 'Escape') {
                event.preventDefault();
                this.close({ focus: true });
            }
        };
        this._onViewportChange = () => {
            if (!this._open) return;
            if (this._positionFrame) return;
            this._positionFrame = requestAnimationFrame(() => {
                this._positionFrame = 0;
                if (this._open) this.position();
            });
        };
        // The browser takes the list out of the top layer on its own when the dialog holding
        // it closes. Without this, the component would still believe it was open and refuse
        // to reopen until the page was reloaded.
        this._onPopoverToggle = (event) => {
            if (event.newState !== 'closed' || !this._open) return;
            this._open = false;
            this._popover.classList.remove('is-open');
            this._popover.hidden = true;
            this._trigger.setAttribute('aria-expanded', 'false');
            this._trigger.classList.remove('is-open');
            this._filter = '';
            this._focusedIndex = -1;
        };

        this._trigger?.addEventListener('click', this._onTriggerClick);
        this._trigger?.addEventListener('keydown', this._onTriggerKeydown);
        this._search?.addEventListener('input', this._onSearchInput);
        this._search?.addEventListener('keydown', this._onSearchKeydown);
        this._list?.addEventListener('keydown', this._onListKeydown);
        this._popover?.addEventListener('toggle', this._onPopoverToggle);
        document.addEventListener('pointerdown', this._onOutsidePointer, true);
        document.addEventListener('keydown', this._onDocumentKeydown);
        window.addEventListener('scroll', this._onViewportChange, true);
        window.addEventListener('resize', this._onViewportChange);
    }

    unbindEvents() {
        this._trigger?.removeEventListener('click', this._onTriggerClick);
        this._trigger?.removeEventListener('keydown', this._onTriggerKeydown);
        this._search?.removeEventListener('input', this._onSearchInput);
        this._search?.removeEventListener('keydown', this._onSearchKeydown);
        this._list?.removeEventListener('keydown', this._onListKeydown);
        this._popover?.removeEventListener('toggle', this._onPopoverToggle);
        document.removeEventListener('pointerdown', this._onOutsidePointer, true);
        document.removeEventListener('keydown', this._onDocumentKeydown);
        window.removeEventListener('scroll', this._onViewportChange, true);
        window.removeEventListener('resize', this._onViewportChange);
        if (this._positionFrame) cancelAnimationFrame(this._positionFrame);
        this._positionFrame = 0;
    }

    /** A neutral glyph for an empty picker, so the control never looks like a broken image. */
    placeholderIcon() {
        const isNetwork = /network/i.test(this.placeholder);
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('viewBox', '0 0 24 24');
        svg.setAttribute('fill', 'none');
        svg.setAttribute('stroke', 'currentColor');
        svg.setAttribute('stroke-width', '1.7');
        svg.setAttribute('stroke-linecap', 'round');
        svg.setAttribute('stroke-linejoin', 'round');
        svg.innerHTML = isNetwork
            ? '<path d="M10 13a5 5 0 0 0 7.07 0l2-2a5 5 0 0 0-7.07-7.07l-1.1 1.1"></path><path d="M14 11a5 5 0 0 0-7.07 0l-2 2a5 5 0 0 0 7.07 7.07l1.1-1.1"></path>'
            : '<ellipse cx="12" cy="6.5" rx="7.5" ry="3.2"></ellipse><path d="M4.5 6.5v5c0 1.8 3.4 3.2 7.5 3.2s7.5-1.4 7.5-3.2v-5"></path><path d="M4.5 11.5v5c0 1.8 3.4 3.2 7.5 3.2s7.5-1.4 7.5-3.2v-5"></path>';
        return svg;
    }

    /** Put an option's real artwork, or its monogram, inside a tile. */
    fillIcon(container, option) {
        container.replaceChildren();
        if (option.icon) {
            const image = document.createElement('img');
            image.src = option.icon;
            image.alt = '';
            image.loading = 'lazy';
            image.decoding = 'async';
            image.addEventListener('error', () => {
                image.remove();
                container.appendChild(this.monogram(option));
            }, { once: true });
            container.appendChild(image);
            return;
        }
        container.appendChild(this.monogram(option));
    }

    monogram(option) {
        const span = document.createElement('span');
        span.className = 'ds-icon-mono';
        const color = /^#[0-9a-f]{3,8}$/i.test(String(option.color || ''))
            ? option.color
            : this.getDeterministicColor(option.value);
        span.style.background = color;
        span.textContent = option.monogram || String(option.value || '?').slice(0, 3).toUpperCase();
        return span;
    }

    getDeterministicColor(str) {
        let hash = 0;
        const text = String(str || '');
        for (let i = 0; i < text.length; i += 1) {
            hash = text.charCodeAt(i) + ((hash << 5) - hash);
        }
        const colors = [
            '#F7931A', '#627EEA', '#BFBBBB', '#8DC351', '#9945FF',
            '#C2A633', '#23292F', '#0033AD', '#E84142', '#F3BA2F',
            '#E6007A', '#8247E5', '#0088CC', '#FF060A', '#2775CA',
            '#26A17B'
        ];
        return colors[Math.abs(hash) % colors.length];
    }

    placeholderHint() {
        const placeholder = this.placeholder;
        if (/coin first/i.test(placeholder)) return 'Choose a coin first';
        if (/network/i.test(placeholder)) return 'Pick the matching chain';
        return 'Tap to choose';
    }

    renderTrigger() {
        if (!this._rendered) return;

        const trigger = this._trigger;
        const selected = this._options.find((option) => option.value === this._value);

        trigger.disabled = this._disabled;
        trigger.setAttribute('aria-label', this.placeholder);
        trigger.setAttribute('aria-expanded', String(this._open));
        trigger.setAttribute('tabindex', this._disabled ? '-1' : '0');
        trigger.classList.toggle('is-open', this._open);
        trigger.classList.toggle('is-placeholder', !selected);

        if (selected) {
            this._triggerLabel.textContent = selected.label || selected.value;
            this._triggerSub.textContent = selected.description || selected.badge || '';
            this._triggerSub.hidden = !this._triggerSub.textContent;
            this.fillIcon(this._triggerIcon, selected);
        } else {
            this._triggerLabel.textContent = this.placeholder;
            this._triggerSub.textContent = this.placeholderHint();
            this._triggerSub.hidden = false;
            this._triggerIcon.replaceChildren(this.placeholderIcon());
        }
    }

    renderOptions() {
        if (!this._rendered) return;

        const options = this.filteredOptions();
        this._list.replaceChildren();

        options.forEach((option, index) => {
            const isSelected = option.value === this._value;
            const row = document.createElement('li');
            row.className = 'ds-option';
            row.id = `ds-option-${index}`;
            row.dataset.value = option.value;
            row.dataset.index = String(index);
            row.setAttribute('role', 'option');
            row.setAttribute('aria-selected', String(isSelected));
            if (option.disabled) row.setAttribute('aria-disabled', 'true');
            if (isSelected) row.classList.add('is-selected');
            if (option.disabled) row.classList.add('is-disabled');
            if (index === this._focusedIndex) row.classList.add('is-focused');

            const icon = document.createElement('span');
            icon.className = 'ds-icon ds-icon-md';
            icon.setAttribute('aria-hidden', 'true');
            this.fillIcon(icon, option);
            row.appendChild(icon);

            const copy = document.createElement('span');
            copy.className = 'ds-option-copy';
            const label = document.createElement('span');
            label.className = 'ds-option-label';
            label.textContent = option.label || option.value;
            copy.appendChild(label);
            if (option.description) {
                const sub = document.createElement('span');
                sub.className = 'ds-option-sub';
                sub.textContent = option.description;
                copy.appendChild(sub);
            }
            row.appendChild(copy);

            if (option.badge) {
                const badge = document.createElement('span');
                badge.className = 'ds-option-badge';
                badge.textContent = option.badge;
                row.appendChild(badge);
            }

            if (isSelected) {
                const check = document.createElement('span');
                check.className = 'ds-check';
                check.setAttribute('aria-hidden', 'true');
                check.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>';
                row.appendChild(check);
            }

            row.addEventListener('mouseenter', () => {
                if (!option.disabled) this.setFocus(index, { scroll: false });
            });
            row.addEventListener('click', () => this.select(option.value));
            this._list.appendChild(row);
        });

        this._list.hidden = options.length === 0;
        this._empty.hidden = options.length > 0;
        this._empty.textContent = this._filter
            ? `No matches for "${this._filter}". Try a ticker or a full name.`
            : 'No options available.';

        this._headTitle.textContent = this.placeholder;
        if (this._filter && options.length !== this._options.length) {
            this._count.textContent = `${options.length} of ${this._options.length}`;
        } else {
            this._count.textContent = `${this._options.length}`;
        }

        this.setActiveDescendant();
    }

    setActiveDescendant() {
        const options = this.filteredOptions();
        const option = options[this._focusedIndex];
        const id = option ? `ds-option-${this._focusedIndex}` : '';
        for (const target of [this._search, this._list]) {
            if (!target) continue;
            if (id) target.setAttribute('aria-activedescendant', id);
            else target.removeAttribute('aria-activedescendant');
        }
    }

    setFocus(index, { scroll = true } = {}) {
        const options = this.filteredOptions();
        if (!options.length) {
            this._focusedIndex = -1;
            return;
        }
        const next = Math.max(0, Math.min(index, options.length - 1));
        this._focusedIndex = next;
        [...this._list.children].forEach((row, rowIndex) => {
            row.classList.toggle('is-focused', rowIndex === next);
        });
        this.setActiveDescendant();
        if (scroll) this.scrollFocused();
    }

    moveFocus(delta) {
        const options = this.filteredOptions();
        if (!options.length) return;
        let next = this._focusedIndex + delta;
        if (next < 0) next = options.length - 1;
        if (next >= options.length) next = 0;
        this.setFocus(next);
    }

    scrollFocused() {
        const row = this._list.children[this._focusedIndex];
        if (!row) return;
        const listRect = this._list.getBoundingClientRect();
        const rowRect = row.getBoundingClientRect();
        if (rowRect.top < listRect.top) {
            this._list.scrollTop -= (listRect.top - rowRect.top) + 6;
        } else if (rowRect.bottom > listRect.bottom) {
            this._list.scrollTop += (rowRect.bottom - listRect.bottom) + 6;
        }
    }

    select(value) {
        const option = this._options.find((entry) => entry.value === value);
        if (!option || option.disabled) return;
        this._value = value;
        this.setAttribute('value', value);
        this.updateSelectedOption();
        this.renderTrigger();
        this.close({ focus: true });
        this.dispatchEvent(new CustomEvent('change', {
            detail: { value, option },
            bubbles: true,
            composed: true
        }));
    }

    updateSelectedOption() {
        [...this._list.children].forEach((row) => {
            const isSelected = row.dataset.value === this._value;
            row.classList.toggle('is-selected', isSelected);
            row.setAttribute('aria-selected', String(isSelected));
            const label = row.querySelector('.ds-option-label');
            if (label) label.style.color = '';
            const check = row.querySelector('.ds-check');
            if (check) check.remove();
        });
        // The tick is part of the selected row's structure, so the list is rebuilt rather than
        // patched. It only runs on a selection, not on every keystroke.
        if (this._rendered) this.renderOptions();
    }

    open() {
        if (this._disabled || this._open) return;
        this._open = true;
        this._filter = '';
        this._search.value = '';
        this._searchEnabled = this.searchable;
        this._searchWrap.hidden = !this._searchEnabled;

        const options = this.filteredOptions();
        const selectedIndex = options.findIndex((option) => option.value === this._value);
        this._focusedIndex = selectedIndex >= 0 ? selectedIndex : (options.length ? 0 : -1);
        this.renderOptions();

        this._popover.hidden = false;
        this.showInTopLayer();
        this._popover.classList.add('is-open');
        this._trigger.setAttribute('aria-expanded', 'true');
        this._trigger.classList.add('is-open');
        this.position();
        this.scrollFocused();

        requestAnimationFrame(() => {
            if (!this._open) return;
            this.position();
            if (this._searchEnabled) this._search.focus({ preventScroll: true });
            else this._list.focus({ preventScroll: true });
        });
    }

    close({ focus = false } = {}) {
        if (!this._open) return;
        this._open = false;
        this.hideFromTopLayer();
        this._popover.classList.remove('is-open');
        this._popover.hidden = true;
        this._trigger.setAttribute('aria-expanded', 'false');
        this._trigger.classList.remove('is-open');
        this._filter = '';
        this._focusedIndex = -1;
        this._search.value = '';
        this._search.removeAttribute('aria-activedescendant');
        this._list.removeAttribute('aria-activedescendant');
        if (focus) this._trigger.focus({ preventScroll: true });
    }

    toggle() {
        if (this._open) this.close();
        else this.open();
    }

    /**
     * Puts the list in the top layer, so no ancestor can move or clip it.
     *
     * `position: fixed` is only viewport-relative while no ancestor creates a containing
     * block. A card that lifts on hover with `transform: translateY(-1px)` does create one
     * -- and the wallet settings cards do exactly that, so the list opened offset from its
     * control, was clipped at the dialog edge, and the click that should have chosen a coin
     * landed on the dialog scrim and closed the whole dialog. The top layer escapes ancestor
     * transforms and overflow entirely, which is why it is used rather than layer after
     * layer of `position: absolute` workarounds.
     *
     * `popover="manual"` keeps our own open/close handling: an auto popover would close
     * itself on the next click, including the click that selects an option. Browsers without
     * the API keep the previous fixed-position behaviour, which still works when nothing
     * around the control is transformed.
     */
    showInTopLayer() {
        if (!this._popover || typeof this._popover.showPopover !== 'function') return;
        try {
            if (!this._popover.matches(':popover-open')) this._popover.showPopover();
        } catch {
            // Not connected, or already showing: either way the list is painted by the
            // fallback path above, so there is nothing to repair.
        }
    }

    hideFromTopLayer() {
        if (!this._popover || typeof this._popover.hidePopover !== 'function') return;
        try {
            if (this._popover.matches(':popover-open')) this._popover.hidePopover();
        } catch {
            // Already closed by the browser (the dialog was dismissed, for instance).
        }
    }

    /**
     * Place the list in the viewport rather than in the dialog's scroll box.
     *
     * The cashier dialog is `overflow: hidden` and its body scrolls, so an absolutely positioned
     * list was clipped at the dialog edge -- the bottom coins were unreachable. A fixed element
     * is not clipped by an ancestor's overflow, and measuring the trigger lets the list flip above
     * the field when there is more room there.
     */
    position() {
        if (!this._open) return;
        const rect = this._trigger.getBoundingClientRect();
        const margin = 10;
        const viewportWidth = document.documentElement.clientWidth || window.innerWidth;
        const viewportHeight = window.innerHeight;

        const width = Math.min(Math.max(rect.width, 280), viewportWidth - margin * 2);
        const dialog = this.closest('dialog');
        const dialogRect = dialog ? dialog.getBoundingClientRect() : null;
        const maxRight = dialogRect ? Math.min(viewportWidth - margin, dialogRect.right - margin) : viewportWidth - margin;
        const minLeft = dialogRect ? Math.max(margin, dialogRect.left + margin) : margin;
        let left = rect.left;
        if (left + width > maxRight) {
            left = Math.max(minLeft, rect.right - width);
        }
        if (left + width > viewportWidth - margin) left = viewportWidth - margin - width;
        if (left < margin) left = margin;

        const spaceBelow = viewportHeight - rect.bottom - margin - 8;
        const spaceAbove = rect.top - margin - 8;
        const placeUp = spaceBelow < 230 && spaceAbove > spaceBelow;
        const available = Math.max(170, placeUp ? spaceAbove : spaceBelow);
        const maxHeight = Math.min(380, available);

        this._popover.style.width = `${Math.round(width)}px`;
        this._popover.style.left = `${Math.round(left)}px`;
        this._popover.style.maxHeight = `${Math.round(maxHeight)}px`;

        const height = Math.min(this._popover.offsetHeight || maxHeight, maxHeight);
        const top = placeUp
            ? Math.max(margin, rect.top - height - 8)
            : Math.min(rect.bottom + 8, viewportHeight - margin - height);

        this._popover.style.top = `${Math.round(top)}px`;
        this._popover.classList.toggle('is-up', placeUp);
    }

    handleTriggerKeydown(event) {
        if (this._disabled) return;
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            if (this._open) this.moveFocus(event.key === 'ArrowUp' ? -1 : 1);
            else this.open();
            return;
        }
        if (event.key === 'Escape' && this._open) {
            event.preventDefault();
            this.close({ focus: true });
        }
    }

    handleSearchKeydown(event) {
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            this.moveFocus(event.key === 'ArrowDown' ? 1 : -1);
            return;
        }
        if (event.key === 'Enter') {
            event.preventDefault();
            this.selectFocused();
            return;
        }
        if (event.key === 'Escape') {
            event.preventDefault();
            this.close({ focus: true });
            return;
        }
        if (event.key === 'Tab') this.close();
    }

    handleListKeydown(event) {
        switch (event.key) {
            case 'ArrowDown':
                event.preventDefault();
                this.moveFocus(1);
                break;
            case 'ArrowUp':
                event.preventDefault();
                this.moveFocus(-1);
                break;
            case 'Home':
                event.preventDefault();
                this.setFocus(0);
                break;
            case 'End':
                event.preventDefault();
                this.setFocus(this.filteredOptions().length - 1);
                break;
            case 'Enter':
            case ' ':
                event.preventDefault();
                this.selectFocused();
                break;
            case 'Escape':
                event.preventDefault();
                this.close({ focus: true });
                break;
            case 'Tab':
                this.close();
                break;
        }
    }

    selectFocused() {
        const option = this.filteredOptions()[this._focusedIndex];
        if (option) this.select(option.value);
    }

    focusTrigger() {
        this._trigger?.focus({ preventScroll: true });
    }
}

if (!customElements.get('dark-select')) {
    customElements.define('dark-select', DarkSelect);
}

if (typeof module !== 'undefined' && module.exports) {
    module.exports = DarkSelect;
}
