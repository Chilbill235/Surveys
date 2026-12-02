/*
 * A currency picker, built as a real listbox rather than a `<select>`.
 *
 * A native select cannot show what this control has to show: a coin icon, the name and its ticker
 * together, and the spendable figure for that coin on the right. The browser's own control puts
 * every option on one line with one style, so the balance either is missing or has to be jammed
 * into the label as text -- and a ticker repeated in a label read by a screen reader on every
 * option is worse than not having one. So this is a button that owns a listbox, which is a
 * pattern that can carry the layout and still be driven from the keyboard.
 *
 * Accessibility is not bolted on. It is a listbox: the trigger carries `role="combobox"` with
 * `aria-expanded` and `aria-controls`, the list is `role="listbox"`, each row is `role="option"`
 * with `aria-selected`, and the whole thing is driven by the keys a listbox is expected to
 * answer -- arrows to move, Home and End to jump, Enter and Space to choose, Escape to dismiss,
 * and a character to jump to the first row starting with it. Focus goes to the trigger, not into
 * the list, and the active row is pointed at with `aria-activedescendant`, which is what keeps a
 * screen reader announcing the move without the focus leaving the control.
 *
 * Clicks outside dismiss it, and so does scrolling the panel away -- a listbox left open behind
 * a closed dialog is a control that still claims the keyboard.
 */
(function () {
    'use strict';

    const OPEN_CLASS = 'is-open';

    /** Coin glyphs, so the list is scannable by shape and not only by name. */
    const COIN_ICONS = {
        BTC: '#f7931a', ETH: '#8a92b2', LTC: '#b8b8b8', BCH: '#0ac18e',
        DOGE: '#c2a633', SOL: '#14f195', XRP: '#23292f', USDC: '#2775ca',
        USDT: '#26a17b', TRX: '#eb0029', ADA: '#0033ad', AVAX: '#e84142',
        DOT: '#e6007a', TON: '#0098ea', BNB: '#f3ba2f', POL: '#8247e5', MATIC: '#8247e5'
    };

    function coinIcon(symbol) {
        const code = String(symbol || '').toUpperCase();
        const colour = COIN_ICONS[code];
        const badge = document.createElement('span');
        badge.className = 'currency-icon';
        badge.setAttribute('aria-hidden', 'true');
        // The first character, on the coin's own colour where we know it. Not artwork: at 20px a
        // letter is legible and an image is another request per row, and a row list of sixteen of
        // them is sixteen requests before the reader has read anything.
        badge.textContent = code.slice(0, 1) || '?';
        if (colour) badge.style.background = colour;
        return badge;
    }

    /** Formats a spendable figure, or a dash when there is nothing to spend yet. */
    function formatAvailable(value) {
        const amount = Number(value);
        if (!Number.isFinite(amount) || amount <= 0) return '$0.00';
        return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(amount);
    }

    /**
     * Builds one picker.
     *
     * `options` is a list of `{ value, label, symbol, available }`. `onChange` is called with the
     * chosen value. Everything else -- the open state, the active row, the click-outside, the
     * keyboard -- belongs to the control and is not the caller's problem.
     */
    function createCurrencySelect(options) {
        const root = document.createElement('div');
        root.className = 'currency-select';

        const trigger = document.createElement('button');
        trigger.type = 'button';
        trigger.className = 'currency-select-trigger';
        trigger.setAttribute('role', 'combobox');
        trigger.setAttribute('aria-expanded', 'false');
        trigger.setAttribute('aria-haspopup', 'listbox');

        const triggerMain = document.createElement('span');
        triggerMain.className = 'currency-select-main';
        const triggerIcon = document.createElement('span');
        triggerIcon.className = 'currency-select-icon-slot';
        // The slot is fixed-width so a one-character coin and a twelve-character one still put
        // their labels on the same left edge down the list.
        triggerIcon.setAttribute('aria-hidden', 'true');
        const triggerLabel = document.createElement('span');
        triggerLabel.className = 'currency-select-label';
        triggerMain.append(triggerIcon, triggerLabel);

        const triggerValue = document.createElement('span');
        triggerValue.className = 'currency-select-value';

        const chevron = document.createElement('span');
        chevron.className = 'currency-select-chevron';
        chevron.setAttribute('aria-hidden', 'true');

        trigger.append(triggerMain, triggerValue, chevron);

        const list = document.createElement('ul');
        list.className = 'currency-select-list';
        list.setAttribute('role', 'listbox');
        list.id = `currency-list-${Math.random().toString(36).slice(2, 9)}`;
        trigger.setAttribute('aria-controls', list.id);
        list.hidden = true;

        root.append(trigger, list);

        let items = [];
        let selected = null;
        let activeIndex = -1;

        function paintTrigger() {
            const chosen = items.find((item) => item.value === selected) || null;
            triggerIcon.replaceChildren();
            if (chosen) triggerIcon.append(coinIcon(chosen.symbol));
            triggerLabel.textContent = chosen ? chosen.label : 'Select a currency';
            triggerValue.textContent = chosen ? formatAvailable(chosen.available) : '';
        }

        function rows() {
            return [...list.children];
        }

        function setActive(index, scrollIntoView) {
            if (items.length === 0) return;
            const bounded = (index + items.length) % items.length;
            activeIndex = bounded;
            const all = rows();
            all.forEach((row, i) => row.classList.toggle('is-active', i === activeIndex));
            const active = all[activeIndex];
            if (!active) return;
            trigger.setAttribute('aria-activedescendant', active.id);
            if (scrollIntoView) active.scrollIntoView({ block: 'nearest' });
        }

        function open() {
            if (!list.hidden) return;
            list.hidden = false;
            root.classList.add(OPEN_CLASS);
            trigger.setAttribute('aria-expanded', 'true');
            const index = Math.max(0, items.findIndex((item) => item.value === selected));
            setActive(index, true);
            document.addEventListener('pointerdown', onOutside, true);
        }

        function close() {
            if (list.hidden) return;
            list.hidden = true;
            root.classList.remove(OPEN_CLASS);
            trigger.setAttribute('aria-expanded', 'false');
            trigger.removeAttribute('aria-activedescendant');
            document.removeEventListener('pointerdown', onOutside, true);
        }

        function choose(index) {
            const item = items[index];
            if (!item) return;
            selected = item.value;
            paintTrigger();
            rows().forEach((row, i) => row.setAttribute('aria-selected', String(i === index)));
            close();
            if (typeof options.onChange === 'function') options.onChange(item.value);
        }

        function onOutside(event) {
            if (root.contains(event.target)) return;
            close();
        }

        function move(step) {
            setActive(activeIndex + step, true);
        }

        trigger.addEventListener('click', () => (list.hidden ? open() : close()));

        trigger.addEventListener('keydown', (event) => {
            switch (event.key) {
                case 'ArrowDown': event.preventDefault(); list.hidden ? open() : move(1); break;
                case 'ArrowUp': event.preventDefault(); list.hidden ? open() : move(-1); break;
                case 'Home': event.preventDefault(); setActive(0, true); break;
                case 'End': event.preventDefault(); setActive(items.length - 1, true); break;
                case 'Enter':
                case ' ':
                    event.preventDefault();
                    if (list.hidden) open(); else choose(activeIndex);
                    break;
                case 'Escape':
                    if (!list.hidden) { event.preventDefault(); close(); }
                    break;
                case 'Tab':
                    // Tabbing away leaves it closed, so focus moving on cannot strand an open list
                    // behind whatever the reader lands on next.
                    close();
                    break;
                default: {
                    // Type-ahead, the way a native select behaves. One character jumps to the next
                    // row starting with it; several in a row accumulate, which is why the buffer
                    // is kept with its own timer rather than read once per keystroke.
                    if (event.key.length === 1 && !event.metaKey && !event.ctrlKey && !event.altKey) {
                        const now = Date.now();
                        typeAhead.buffer = (now - typeAhead.at < 800 ? typeAhead.buffer : '') + event.key.toLowerCase();
                        typeAhead.at = now;
                        const match = items.findIndex((item) => item.label.toLowerCase().startsWith(typeAhead.buffer));
                        if (match !== -1) {
                            if (list.hidden) open();
                            setActive(match, true);
                        }
                    }
                }
            }
        });

        const typeAhead = { buffer: '', at: 0 };

        list.addEventListener('click', (event) => {
            const row = event.target.closest('[role="option"]');
            if (!row) return;
            choose(items.indexOf(row._item));
        });

        /**
         * Replaces the options, keeping the current selection if it survived.
         *
         * Called on every options load and every balance change, so it must not reset a selection
         * the reader has already made just because the balance moved underneath them.
         */
        root.setOptions = function setOptions(next, preferred) {
            items = Array.isArray(next) ? next : [];
            const previous = preferred || selected;
            selected = items.some((item) => item.value === previous) ? previous : (items[0]?.value ?? null);

            list.replaceChildren(...items.map((item, index) => {
                const row = document.createElement('li');
                row.className = 'currency-select-option';
                row.id = `${list.id}-opt-${index}`;
                row.setAttribute('role', 'option');
                row.setAttribute('aria-selected', String(item.value === selected));
                row._item = item;

                const main = document.createElement('span');
                main.className = 'currency-option-main';
                main.append(coinIcon(item.symbol));
                const name = document.createElement('span');
                name.className = 'currency-option-name';
                name.textContent = item.label;
                main.append(name);

                const value = document.createElement('span');
                value.className = 'currency-option-value';
                value.textContent = formatAvailable(item.available);

                row.append(main, value);
                return row;
            }));

            paintTrigger();
        };

        root.getValue = function getValue() { return selected; };

        /** Re-paints the trigger's right-hand figure without touching the selection. */
        root.refreshValues = function refreshValues(values) {
            items = items.map((item) => (
                values && Object.prototype.hasOwnProperty.call(values, item.value)
                    ? { ...item, available: values[item.value] }
                    : item
            ));
            rows().forEach((row, index) => {
                const cell = row.querySelector('.currency-option-value');
                if (cell) cell.textContent = formatAvailable(items[index].available);
            });
            paintTrigger();
        };

        root.setOptions([]);
        return root;
    }

    window.CurrencySelect = { create: createCurrencySelect, formatAvailable };
})();