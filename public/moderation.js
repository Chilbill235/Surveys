/**
 * Staff support moderation.
 *
 * The queue is a staff view of the same tickets the player-facing help desk creates. A reply
 * here writes to the player-visible thread and the server emails it to the address on the
 * request. Nothing in this file decides who is staff: it asks the server and only paints the
 * tab when the answer is owner or moderator.
 */
(function () {
    'use strict';

    const TOKEN_KEY = 'hoodbitsCasinoSession';
    const state = {
        access: null,
        tickets: [],
        active: null,
        loading: false,
        query: ''
    };

    function token() {
        try {
            const value = sessionStorage.getItem(TOKEN_KEY);
            return typeof value === 'string' && value.split('.').length === 3 ? value : null;
        } catch {
            return null;
        }
    }

    function escapeHtml(value) {
        return String(value ?? '').replace(/[&<>"']/g, (char) => ({
            '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
        }[char]));
    }

    function formatDate(value) {
        const date = new Date(value || Date.now());
        if (Number.isNaN(date.getTime())) return '';
        return date.toLocaleString(undefined, {
            month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit'
        });
    }

    function el(id) {
        return document.getElementById(id);
    }

    function setStatus(text, tone = '') {
        const node = el('moderation-status');
        if (!node) return;
        node.textContent = text || '';
        node.className = `moderation-status${tone ? ` is-${tone}` : ''}`;
    }

    async function api(path, options = {}) {
        const session = token();
        if (!session) throw new Error('Sign in to use the support queue.');
        const response = await fetch(path, {
            ...options,
            headers: {
                Accept: 'application/json',
                ...(options.body ? { 'Content-Type': 'application/json' } : {}),
                Authorization: `Bearer ${session}`,
                ...(options.headers || {})
            },
            credentials: 'same-origin'
        });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(payload.error || 'The request could not be completed.');
        return payload;
    }

    function fallBackFromStaffPath() {
        if (window.location.pathname !== '/account/moderation') return;
        window.HoodbitsAccountTabs?.showTab('profile', { push: false });
        try { window.history.replaceState({ tab: 'profile' }, '', '/account/profile'); } catch { /* no history */ }
    }

    async function initAccess() {
        if (!el('account-panel-moderation')) return;
        if (!token()) { fallBackFromStaffPath(); return; }
        let access;
        try {
            access = await api('/api/user/moderation/access');
        } catch {
            fallBackFromStaffPath();
            return;
        }
        if (!access?.isStaff) { fallBackFromStaffPath(); return; }
        state.access = access;
        const tab = el('account-tab-moderation');
        if (tab) tab.hidden = false;
        const role = el('moderation-role');
        if (role) role.textContent = access.isOwner ? 'Owner' : 'Moderator';
        if (window.location.pathname === '/account/moderation') {
            window.HoodbitsAccountTabs?.showTab('moderation', { push: false });
        }
        loadQueue();
    }

    function counts() {
        return state.tickets.reduce((totals, ticket) => {
            totals.total += 1;
            if (Object.prototype.hasOwnProperty.call(totals, ticket.status)) totals[ticket.status] += 1;
            return totals;
        }, { total: 0, open: 0, pending: 0, resolved: 0, closed: 0 });
    }

    function paintCounts() {
        const totals = counts();
        for (const key of ['open', 'pending', 'resolved', 'total']) {
            const node = el(`moderation-count-${key}`);
            if (node) node.textContent = String(totals[key] || 0);
        }
    }

    function visibleTickets() {
        const filter = el('moderation-filter')?.value || '';
        if (!filter) return state.tickets;
        return state.tickets.filter((ticket) => ticket.status === filter);
    }

    function renderList() {
        const list = el('moderation-list');
        if (!list) return;
        paintCounts();
        const tickets = visibleTickets();
        if (tickets.length === 0) {
            list.innerHTML = '<p class="moderation-empty">No requests match this view.</p>';
            return;
        }
        list.innerHTML = tickets.map((ticket) => `
            <button type="button" class="moderation-card${state.active?.reference === ticket.reference ? ' is-active' : ''}"
                    data-moderation-ticket="${escapeHtml(ticket.reference)}">
                <span class="moderation-card-top">
                    <span class="support-status support-status-${escapeHtml(ticket.status)}">${escapeHtml(ticket.status)}</span>
                    <span class="moderation-card-priority is-${escapeHtml(ticket.priority)}">${escapeHtml(ticket.priority)}</span>
                    <span class="moderation-card-date">${escapeHtml(formatDate(ticket.updatedAt || ticket.createdAt))}</span>
                </span>
                <strong>${escapeHtml(ticket.subject || 'Support request')}</strong>
                <span class="moderation-card-preview">${escapeHtml(ticket.lastMessage || 'No messages yet.')}</span>
                <span class="moderation-card-foot">
                    <span>${escapeHtml(ticket.reference)}</span>
                    <span>${escapeHtml(ticket.name || 'Player')} · ${escapeHtml(ticket.email || '')}</span>
                </span>
            </button>
        `).join('');
    }

    async function loadQueue() {
        if (state.loading) return;
        state.loading = true;
        setStatus('Loading the queue…');
        try {
            const query = state.query ? `?q=${encodeURIComponent(state.query)}` : '';
            const payload = await api(`/api/staff/support/tickets${query}`);
            state.tickets = Array.isArray(payload.tickets) ? payload.tickets : [];
            renderList();
            setStatus(state.tickets.length ? `${state.tickets.length} request${state.tickets.length === 1 ? '' : 's'} in the queue.` : 'The queue is empty.');
            if (state.active?.reference) {
                const still = state.tickets.some((ticket) => ticket.reference === state.active.reference);
                if (still) await openTicket(state.active.reference, { silent: true });
            }
        } catch (error) {
            setStatus(error.message || 'Could not load the support queue.', 'error');
        } finally {
            state.loading = false;
        }
    }

    function renderThread(ticket) {
        const thread = el('moderation-thread');
        if (!thread) return;
        const messages = Array.isArray(ticket.messages) ? ticket.messages : [];
        if (messages.length === 0) {
            thread.innerHTML = '<p class="moderation-empty">No messages on this request yet.</p>';
            return;
        }
        thread.innerHTML = messages.map((message) => {
            const isSupport = message.author === 'support';
            return `
                <div class="moderation-message ${isSupport ? 'is-support' : 'is-player'}">
                    <span class="moderation-message-who">${isSupport ? escapeHtml(message.staffName || 'Hoodbits Support') : escapeHtml(ticket.name || 'Player')}</span>
                    <p>${escapeHtml(message.body || '')}</p>
                    <span class="moderation-message-time">${escapeHtml(formatDate(message.createdAt))}</span>
                </div>`;
        }).join('');
        thread.scrollTop = thread.scrollHeight;
    }

    function paintDetail(ticket) {
        state.active = ticket;
        const detail = el('moderation-detail');
        if (detail) detail.hidden = false;
        const reference = el('moderation-detail-ref');
        if (reference) reference.textContent = ticket.reference;
        const subject = el('moderation-detail-subject');
        if (subject) subject.textContent = ticket.subject || 'Support request';
        const customer = el('moderation-detail-customer');
        if (customer) {
            customer.textContent = [
                ticket.name,
                ticket.email,
                ticket.accountUsername ? `@${ticket.accountUsername}` : '',
                ticket.assignedName ? `Assigned to ${ticket.assignedName}` : ''
            ].filter(Boolean).join(' · ');
        }
        const status = el('moderation-detail-status');
        if (status) {
            status.textContent = ticket.status;
            status.className = `support-status support-status-${ticket.status}`;
        }
        const select = el('moderation-reply-status');
        if (select && ['pending', 'resolved', 'closed'].includes(ticket.status)) select.value = ticket.status;
        renderThread(ticket);
        renderList();
    }

    async function openTicket(reference, options = {}) {
        if (!reference) return;
        if (!options.silent) setStatus(`Opening ${reference}…`);
        try {
            const payload = await api(`/api/staff/support/tickets/${encodeURIComponent(reference)}`);
            paintDetail(payload.ticket);
            if (!options.silent) setStatus(`Replying to ${payload.ticket.reference}.`);
            el('moderation-reply-text')?.focus();
        } catch (error) {
            setStatus(error.message || 'Could not open that request.', 'error');
        }
    }

    async function sendReply(event) {
        event.preventDefault();
        if (!state.active?.reference) return;
        const text = el('moderation-reply-text');
        const submit = el('moderation-reply-submit');
        const statusText = el('moderation-reply-result');
        const message = String(text?.value || '').trim();
        if (!message) {
            if (statusText) statusText.textContent = 'Write a reply first.';
            text?.focus();
            return;
        }
        if (submit) { submit.disabled = true; submit.textContent = 'Sending…'; }
        if (statusText) statusText.textContent = '';
        try {
            const payload = await api(`/api/staff/support/tickets/${encodeURIComponent(state.active.reference)}/reply`, {
                method: 'POST',
                body: JSON.stringify({
                    message,
                    status: el('moderation-reply-status')?.value || 'pending'
                })
            });
            if (text) text.value = '';
            if (statusText) {
                statusText.textContent = payload.emailSent
                    ? `Reply saved and emailed to the player.`
                    : `Reply saved, but the email could not be sent: ${payload.emailError || 'unknown error'}`;
                statusText.className = `moderation-reply-status-text${payload.emailSent ? ' is-success' : ' is-warning'}`;
            }
            await loadQueue();
            await openTicket(state.active.reference, { silent: true });
        } catch (error) {
            if (statusText) {
                statusText.textContent = error.message || 'The reply could not be sent.';
                statusText.className = 'moderation-reply-status-text is-error';
            }
        } finally {
            if (submit) { submit.disabled = false; submit.textContent = 'Send reply & email'; }
        }
    }

    function wire() {
        if (!el('account-panel-moderation') || el('account-panel-moderation').dataset.wired === 'true') return;
        el('account-panel-moderation').dataset.wired = 'true';

        el('moderation-refresh')?.addEventListener('click', loadQueue);
        el('moderation-filter')?.addEventListener('change', renderList);
        el('moderation-search-form')?.addEventListener('submit', (event) => {
            event.preventDefault();
            state.query = String(el('moderation-search')?.value || '').trim();
            loadQueue();
        });
        el('moderation-search')?.addEventListener('input', () => {
            if (!String(el('moderation-search')?.value || '').trim()) {
                state.query = '';
                loadQueue();
            }
        });
        el('moderation-list')?.addEventListener('click', (event) => {
            const card = event.target.closest('[data-moderation-ticket]');
            if (card) openTicket(card.dataset.moderationTicket);
        });
        el('moderation-reply-form')?.addEventListener('submit', sendReply);
        window.addEventListener('hoodbits:accountTab', (event) => {
            if (event.detail === 'moderation' && state.access) loadQueue();
        });
        window.addEventListener('hoodbits:staffAccess', () => {
            if (!state.access) initAccess();
        });
    }

    document.addEventListener('DOMContentLoaded', () => {
        wire();
        initAccess();
    });
})();
