/**
 * Staff support moderation.
 *
 * The queue is a staff view of the same tickets the player-facing help desk creates. A reply
 * here is written straight into the player-visible thread and the open player panel picks it
 * up within a few seconds. Email is only an optional copy. Nothing in this file decides who
 * is staff: it asks the server and only paints the tab when the answer is owner or moderator.
 */
(function () {
    'use strict';

    const TOKEN_KEY = 'hoodbitsCasinoSession';
    const state = {
        access: null,
        tickets: [],
        active: null,
        loading: false,
        query: '',
        pollTimer: null,
        lastSignature: '',
        listSignature: '',
        // Reference -> the updatedAt the queue last showed. A card whose timestamp moves
        // forward is a request the player touched, and it gets a dot until it is opened.
        seen: new Map(),
        newRefs: new Set(),
        firstLoad: true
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

    function formatRelative(value) {
        const date = new Date(value || Date.now());
        if (Number.isNaN(date.getTime())) return '';
        const seconds = Math.round((Date.now() - date.getTime()) / 1000);
        if (seconds < 45) return 'just now';
        if (seconds < 3600) return `${Math.max(1, Math.round(seconds / 60))}m ago`;
        if (seconds < 86400) return `${Math.round(seconds / 3600)}h ago`;
        if (seconds < 604800) return `${Math.round(seconds / 86400)}d ago`;
        return formatDate(value);
    }

    const FILTER_LABELS = {
        open: 'open',
        pending: 'waiting on a player',
        resolved: 'resolved',
        closed: 'closed'
    };

    function syncFilterButtons() {
        const filter = el('moderation-filter')?.value || '';
        document.querySelectorAll('[data-moderation-filter]').forEach((button) => {
            button.setAttribute('aria-pressed', String((button.dataset.moderationFilter || '') === filter));
        });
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
        const staffTools = el('staff-tools');
        if (staffTools) staffTools.hidden = false;
        const staffRole = el('staff-tools-role');
        if (staffRole) staffRole.textContent = access.isOwner ? 'Owner' : 'Moderator';
        // Verified moderators share the identity queue. Account restrictions, role changes and
        // session revocation remain owner-only.
        const ownerAccountTools = el('owner-account-tools');
        if (ownerAccountTools) ownerAccountTools.hidden = !access.isOwner;
        loadStaffKyc();
        if (access.isOwner) loadOwnerUsers('');
        if (window.location.pathname === '/account/moderation') {
            window.HoodbitsAccountTabs?.showTab('moderation', { push: false });
        }
        loadQueue();
        startLive();
    }

    // A staff queue that only changes when someone presses Refresh is not a support desk.
    // Four seconds is fast enough to feel live without turning an idle tab into a polling
    // loop against the database.
    function startLive() {
        if (state.pollTimer) return;
        state.pollTimer = setInterval(() => {
            if (document.hidden || !state.access) return;
            loadQueue({ silent: true });
        }, 4000);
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
        for (const key of ['open', 'pending', 'resolved', 'closed', 'total']) {
            const node = el(`moderation-count-${key}`);
            if (node) node.textContent = String(totals[key] || 0);
        }
    }

    function visibleTickets() {
        const filter = el('moderation-filter')?.value || '';
        if (!filter) return state.tickets;
        return state.tickets.filter((ticket) => ticket.status === filter);
    }

    function listSignature(tickets) {
        return tickets.map((ticket) => [
            ticket.reference, ticket.status, ticket.priority, ticket.updatedAt,
            ticket.assignedTo || '', String(ticket.lastMessage || '').length
        ].join(':')).join('|');
    }

    function renderList() {
        const list = el('moderation-list');
        if (!list) return;
        paintCounts();
        syncFilterButtons();
        const tickets = visibleTickets();
        const filter = el('moderation-filter')?.value || '';
        // The queue polls every four seconds. Replacing the markup each time reset the
        // list's scroll position and threw away the hovered card, so an unchanged queue
        // is left alone and a changed one keeps the scroll where the reader left it.
        const signature = `${state.active?.reference || ''}::${listSignature(tickets)}`;
        if (signature === state.listSignature) return;
        state.listSignature = signature;
        const scrollTop = list.scrollTop;
        if (tickets.length === 0) {
            const message = state.query
                ? `No requests match “${escapeHtml(state.query)}”.`
                : (filter ? `Nothing is ${FILTER_LABELS[filter] || filter} right now.` : 'The queue is empty.');
            list.innerHTML = `<p class="moderation-empty">${message}</p>`;
            return;
        }
        list.innerHTML = tickets.map((ticket) => `
            <button type="button" class="moderation-card${state.active?.reference === ticket.reference ? ' is-active' : ''}${state.newRefs.has(ticket.reference) ? ' is-new' : ''}"
                    data-moderation-ticket="${escapeHtml(ticket.reference)}"
                    ${state.active?.reference === ticket.reference ? 'aria-current="true"' : ''}>
                <span class="moderation-card-top">
                    <span class="support-status support-status-${escapeHtml(ticket.status)}">${escapeHtml(ticket.status)}</span>
                    <span class="moderation-card-priority is-${escapeHtml(ticket.priority)}">${escapeHtml(ticket.priority)}</span>
                    <span class="moderation-card-date" title="${escapeHtml(formatDate(ticket.updatedAt || ticket.createdAt))}">${escapeHtml(formatRelative(ticket.updatedAt || ticket.createdAt))}</span>
                </span>
                <strong>${escapeHtml(ticket.subject || 'Support request')}</strong>
                <span class="moderation-card-preview">${escapeHtml(ticket.lastMessage || 'No messages yet.')}</span>
                <span class="moderation-card-foot">
                    <span>${escapeHtml(ticket.reference)}</span>
                    <span>${escapeHtml(ticket.name || 'Player')} · ${escapeHtml(ticket.email || '')}</span>
                </span>
            </button>
        `).join('');
        list.scrollTop = scrollTop;
    }

    async function loadQueue(options = {}) {
        if (state.loading) return;
        state.loading = true;
        if (!options.silent) setStatus('Loading the queue…');
        try {
            const query = state.query ? `?q=${encodeURIComponent(state.query)}` : '';
            const payload = await api(`/api/staff/support/tickets${query}`);
            const previous = new Map(state.tickets.map((ticket) => [ticket.reference, ticket.updatedAt]));
            state.tickets = Array.isArray(payload.tickets) ? payload.tickets : [];
            state.tickets.forEach((ticket) => {
                const stamp = ticket.updatedAt || ticket.createdAt || '';
                if (state.firstLoad) { state.seen.set(ticket.reference, stamp); return; }
                if (ticket.reference === state.active?.reference) return;
                if (!previous.has(ticket.reference) || previous.get(ticket.reference) !== stamp) {
                    state.newRefs.add(ticket.reference);
                }
            });
            state.firstLoad = false;
            renderList();
            if (!options.silent) {
                setStatus(state.tickets.length ? `${state.tickets.length} request${state.tickets.length === 1 ? '' : 's'} in the queue. Live updates on.` : 'The queue is empty.');
            }
            // Only re-read the open request when it actually moved. Refetching it on every
            // four-second poll re-rendered the thread and pulled the reader back to the
            // bottom while they were still reading.
            const active = state.active?.reference
                ? state.tickets.find((ticket) => ticket.reference === state.active.reference)
                : null;
            if (active && (active.updatedAt || '') !== (state.active.updatedAt || '')) {
                await openTicket(active.reference, { silent: true });
            }
        } catch (error) {
            if (!options.silent) setStatus(error.message || 'Could not load the support queue.', 'error');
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
        const atBottom = thread.scrollHeight - thread.scrollTop - thread.clientHeight < 48;
        const hadThread = thread.dataset.rendered === 'true';
        thread.innerHTML = messages.map((message) => {
            const isNote = message.author === 'note';
            const isSupport = message.author === 'support';
            const who = isNote
                ? `Internal note · ${message.staffName || 'Staff'}`
                : (isSupport ? (message.staffName || 'Hoodbits Support') : (ticket.name || 'Player'));
            return `
                <div class="moderation-message ${isNote ? 'is-note' : (isSupport ? 'is-support' : 'is-player')}">
                    <span class="moderation-message-who">${escapeHtml(who)}</span>
                    <p>${escapeHtml(message.body || '')}</p>
                    <span class="moderation-message-time">${escapeHtml(formatDate(message.createdAt))}</span>
                </div>`;
        }).join('');
        thread.dataset.rendered = 'true';
        if (atBottom || !hadThread) thread.scrollTop = thread.scrollHeight;
    }

    function ticketSignature(ticket) {
        return `${ticket?.reference || ''}|${ticket?.status || ''}|${ticket?.updatedAt || ''}|${(ticket?.messages || []).length}`;
    }

    /* ---------------------------------------------------------------- owner */

    async function loadOwnerUsers(query = '') {
        if (!state.access?.isOwner) return;
        const statusNode = el('owner-user-status');
        const results = el('owner-user-results');
        if (!results) return;
        if (statusNode) statusNode.textContent = query ? `Searching for “${query}”…` : 'Loading recent accounts…';
        try {
            const payload = await api(`/api/user/owner/users?q=${encodeURIComponent(query)}`);
            const users = Array.isArray(payload.users) ? payload.users : [];
            if (statusNode) statusNode.textContent = users.length ? `${users.length} account${users.length === 1 ? '' : 's'} found.` : 'No matching account.';
            results.innerHTML = users.map((user) => {
                const verified = user.kycStatus === 'verified';
                const isMod = user.role === 'moderator';
                return `
                <article class="owner-user" data-owner-user="${Number(user.id)}" data-owner-kyc="${escapeHtml(user.kycStatus || 'unverified')}" data-owner-role="${escapeHtml(user.role || 'member')}">
                    <div class="owner-user-identity">
                        <strong>${escapeHtml(user.displayName || user.username || `Account ${user.id}`)}</strong>
                        <span>${escapeHtml(user.email || '')}</span>
                        <small>#${Number(user.id)} · ${escapeHtml(user.accountStatus || 'active')} · ${escapeHtml(user.role || 'member')} · KYC ${escapeHtml(user.kycStatus || 'unverified')} · $${Number(user.balance || 0).toFixed(2)}</small>
                    </div>
                    <div class="owner-user-actions">
                        <button type="button" data-owner-status="frozen">Freeze play</button>
                        <button type="button" data-owner-status="banned" class="is-danger">Ban</button>
                        <button type="button" data-owner-status="active">Reactivate</button>
                        <button type="button" data-owner-revoke="true">Revoke sessions</button>
                        ${user.isOwner ? '<span class="owner-user-note">Owner account</span>' : `
                        <button type="button" data-owner-role-set="${isMod ? 'member' : 'moderator'}"
                                ${!isMod && !verified ? 'disabled title="Verify this account before promoting it to moderator"' : ''}>
                            ${isMod ? 'Remove moderator' : 'Make moderator'}
                        </button>`}
                    </div>
                </article>`;
            }).join('');
        } catch (error) {
            if (statusNode) statusNode.textContent = error.message || 'Could not search accounts.';
        }
    }

    async function applyOwnerStatus(userId, status) {
        if (!state.access?.isOwner || !userId) return;
        const statusNode = el('owner-user-status');
        const reason = String(el('owner-action-reason')?.value || '').trim();
        if (statusNode) statusNode.textContent = 'Saving account restriction…';
        try {
            await api(`/api/user/owner/users/${Number(userId)}/status`, {
                method: 'PATCH',
                body: JSON.stringify({ status, reason: reason || undefined })
            });
            if (status === 'banned') {
                await api(`/api/user/owner/users/${Number(userId)}/revoke-sessions`, { method: 'POST' });
            }
            if (statusNode) statusNode.textContent = `Account #${Number(userId)} is now ${status}.`;
            await loadOwnerUsers(String(el('owner-user-query')?.value || '').trim());
        } catch (error) {
            if (statusNode) statusNode.textContent = error.message || 'Could not update the account.';
        }
    }

    async function applyOwnerRole(userId, role) {
        if (!state.access?.isOwner || !userId) return;
        const statusNode = el('owner-user-status');
        if (statusNode) statusNode.textContent = role === 'moderator' ? 'Promoting account…' : 'Removing moderator access…';
        try {
            await api(`/api/user/owner/users/${Number(userId)}/role`, {
                method: 'PATCH',
                body: JSON.stringify({ role })
            });
            if (statusNode) statusNode.textContent = role === 'moderator'
                ? `Account #${Number(userId)} is now a moderator. Their staff tools unlock immediately.`
                : `Account #${Number(userId)} is back to a member account.`;
            await loadOwnerUsers(String(el('owner-user-query')?.value || '').trim());
        } catch (error) {
            if (statusNode) statusNode.textContent = error.message || 'Could not change that role.';
        }
    }

    async function revokeOwnerSessions(userId) {
        if (!state.access?.isOwner || !userId) return;
        const statusNode = el('owner-user-status');
        if (statusNode) statusNode.textContent = 'Revoking sessions…';
        try {
            await api(`/api/user/owner/users/${Number(userId)}/revoke-sessions`, { method: 'POST' });
            if (statusNode) statusNode.textContent = `Every session on account #${Number(userId)} has been revoked.`;
        } catch (error) {
            if (statusNode) statusNode.textContent = error.message || 'Could not revoke those sessions.';
        }
    }

    function kycAge(dateOfBirth) {
        if (!dateOfBirth) return '—';
        const born = new Date(dateOfBirth);
        if (Number.isNaN(born.getTime())) return '—';
        const now = new Date();
        let age = now.getFullYear() - born.getFullYear();
        const month = now.getMonth() - born.getMonth();
        if (month < 0 || (month === 0 && now.getDate() < born.getDate())) age -= 1;
        return Number.isFinite(age) ? String(age) : '—';
    }

    function kycDetailRow(label, value) {
        return `<div><dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value || '—')}</dd></div>`;
    }

    async function loadStaffKyc() {
        if (!state.access?.isStaff) return;
        const statusNode = el('staff-kyc-status');
        const list = el('staff-kyc-list');
        if (!list) return;
        if (statusNode) statusNode.textContent = 'Loading identity submissions…';
        try {
            const payload = await api('/api/user/staff/kyc');
            const pending = Array.isArray(payload.pending) ? payload.pending : [];
            if (statusNode) statusNode.textContent = pending.length
                ? `${pending.length} identity check${pending.length === 1 ? '' : 's'} waiting for review.`
                : 'No identity checks waiting.';
            if (pending.length === 0) {
                list.innerHTML = '<p class="owner-empty">The verification queue is clear.</p>';
                return;
            }
            list.innerHTML = pending.map((row) => {
                const flags = Array.isArray(row.risk_flags) ? row.risk_flags : [];
                const name = row.legal_name || row.display_name || row.username || row.email || `Account ${row.user_id}`;
                return `
                <article class="owner-kyc-card staff-kyc-card" data-staff-kyc-user="${Number(row.user_id)}">
                    <div class="staff-kyc-head">
                        <div class="staff-kyc-identity">
                            <span class="staff-kyc-avatar" aria-hidden="true">${escapeHtml(String(name).slice(0, 2).toUpperCase())}</span>
                            <div>
                                <strong>${escapeHtml(name)}</strong>
                                <span>${escapeHtml(row.email || '')}</span>
                                <small>#${Number(row.user_id)} · ${escapeHtml(row.username ? `@${row.username}` : 'no username')} · ${escapeHtml(row.account_status || 'active')}</small>
                            </div>
                        </div>
                        <span class="staff-kyc-risk is-${escapeHtml(row.risk_level || 'low')}">${escapeHtml(row.risk_level || 'low')} risk</span>
                    </div>
                    <dl class="staff-kyc-details">
                        ${kycDetailRow('Legal name', row.legal_name)}
                        ${kycDetailRow('Date of birth', `${row.date_of_birth ? new Date(row.date_of_birth).toLocaleDateString() : '—'} · age ${kycAge(row.date_of_birth)}`)}
                        ${kycDetailRow('Country', row.country_name || row.country)}
                        ${kycDetailRow('Document', `${String(row.document_type || 'document').replaceAll('_', ' ')} ···· ${row.document_last4 || '----'}`)}
                        ${kycDetailRow('Submitted', formatDate(row.submitted_at))}
                        ${kycDetailRow('Attempts', String(row.attempts || 1))}
                    </dl>
                    ${flags.length ? `<p class="staff-kyc-flags"><strong>Risk flags</strong>${flags.map((flag) => `<span>${escapeHtml(typeof flag === 'string' ? flag : (flag.label || flag.code || JSON.stringify(flag)))}</span>`).join('')}</p>` : '<p class="staff-kyc-flags is-clear"><strong>Risk flags</strong><span>None recorded</span></p>'}
                    <div class="owner-kyc-actions">
                        <button type="button" data-staff-kyc="approve" data-staff-kyc-user="${Number(row.user_id)}">Approve identity</button>
                        <button type="button" class="is-danger" data-staff-kyc="reject" data-staff-kyc-user="${Number(row.user_id)}">Reject</button>
                    </div>
                </article>`;
            }).join('');
        } catch (error) {
            if (statusNode) statusNode.textContent = error.message || 'Could not load identity submissions.';
        }
    }

    async function reviewStaffKyc(userId, decision) {
        if (!state.access?.isStaff || !userId) return;
        const statusNode = el('staff-kyc-status');
        const card = document.querySelector(`[data-staff-kyc-user="${Number(userId)}"]`);
        const reason = String(el('staff-kyc-reason')?.value || '').trim();
        const buttons = card ? [...card.querySelectorAll('button')] : [];
        buttons.forEach((button) => { button.disabled = true; });
        if (statusNode) statusNode.textContent = 'Saving verification decision…';
        try {
            await api(`/api/user/staff/kyc/${Number(userId)}/review`, {
                method: 'POST',
                body: JSON.stringify({ decision, reason: reason || undefined })
            });
            if (statusNode) statusNode.textContent = decision === 'approve'
                ? 'Identity approved. The account can now play and move money.'
                : 'Identity rejected. The player can submit new details.';
            await loadStaffKyc();
        } catch (error) {
            if (statusNode) statusNode.textContent = error.message || 'Could not save that decision.';
            buttons.forEach((button) => { button.disabled = false; });
        }
    }

    function paintDetail(ticket, options = {}) {
        state.active = ticket;
        const signature = ticketSignature(ticket);
        const unchanged = signature === state.lastSignature;
        state.lastSignature = signature;
        const detail = el('moderation-detail');
        if (detail) detail.hidden = false;
        const empty = el('moderation-detail-empty');
        if (empty) empty.hidden = true;
        state.seen.set(ticket.reference, ticket.updatedAt || '');
        state.newRefs.delete(ticket.reference);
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
        if (select && ['open', 'pending', 'resolved', 'closed'].includes(ticket.status)) select.value = ticket.status;
        const ticketStatus = el('moderation-ticket-status');
        if (ticketStatus && ['open', 'pending', 'resolved', 'closed'].includes(ticket.status)) {
            ticketStatus.value = ticket.status;
        }
        const priority = el('moderation-priority');
        if (priority) priority.value = ['low', 'normal', 'high', 'urgent'].includes(ticket.priority)
            ? ticket.priority
            : 'normal';
        const assign = el('moderation-assign');
        if (assign) {
            const mine = Number(ticket.assignedTo) === Number(state.access?.id);
            assign.textContent = ticket.assignedName
                ? (mine ? 'Assigned to you' : `Assigned to ${ticket.assignedName}`)
                : 'Assign to me';
            assign.disabled = mine;
        }
        const unassign = el('moderation-unassign');
        if (unassign) unassign.disabled = !ticket.assignedTo;
        const closeButton = el('moderation-close-ticket');
        if (closeButton) closeButton.disabled = ticket.status === 'closed';
        if (!options.silent || !unchanged) renderThread(ticket);
        renderList();
    }

    async function updateTicket(update) {
        if (!state.active?.reference) return;
        setStatus('Updating request…');
        try {
            const payload = await api(`/api/staff/support/tickets/${encodeURIComponent(state.active.reference)}`, {
                method: 'PATCH',
                body: JSON.stringify(update)
            });
            await loadQueue({ silent: true });
            await openTicket(state.active.reference, { silent: true });
            setStatus(payload.ticket?.status === 'closed'
                ? 'Request closed. The player can still read the thread.'
                : 'Request updated live.');
        } catch (error) {
            setStatus(error.message || 'Could not update this request.', 'error');
        }
    }

    async function openTicket(reference, options = {}) {
        if (!reference) return;
        if (!options.silent) setStatus(`Opening ${reference}…`);
        try {
            const payload = await api(`/api/staff/support/tickets/${encodeURIComponent(reference)}`);
            paintDetail(payload.ticket, options);
            if (!options.silent) setStatus(`Replying to ${payload.ticket.reference}. Live thread.`);
            if (!options.silent) {
                el('moderation-reply-text')?.focus();
                // On a phone the queue sits above the thread, so tapping a request used to
                // leave the reader looking at the same list with the answer off-screen.
                if (window.matchMedia('(max-width: 900px)').matches) {
                    el('moderation-detail')?.scrollIntoView({ block: 'start', behavior: 'smooth' });
                }
            }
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
                    status: el('moderation-reply-status')?.value || 'pending',
                    notifyEmail: false
                })
            });
            if (text) text.value = '';
            if (state.active) {
                state.active = {
                    ...state.active,
                    status: payload.status || state.active.status,
                    updatedAt: new Date().toISOString(),
                    messages: [...(state.active.messages || []), {
                        author: 'support',
                        body: message,
                        createdAt: new Date().toISOString(),
                        staffName: state.access?.isOwner ? 'Owner' : 'Hoodbits Support'
                    }]
                };
                state.lastSignature = ticketSignature(state.active);
                renderThread(state.active);
            }
            if (statusText) {
                statusText.textContent = 'Sent live. The player sees this in their support panel.';
                statusText.className = 'moderation-reply-status-text is-success';
            }
            await loadQueue({ silent: true });
            await openTicket(state.active.reference, { silent: true });
        } catch (error) {
            if (statusText) {
                statusText.textContent = error.message || 'The reply could not be sent.';
                statusText.className = 'moderation-reply-status-text is-error';
            }
        } finally {
            if (submit) { submit.disabled = false; submit.textContent = 'Send live reply'; }
        }
    }

    function wire() {
        if (!el('account-panel-moderation') || el('account-panel-moderation').dataset.wired === 'true') return;
        el('account-panel-moderation').dataset.wired = 'true';

        el('moderation-refresh')?.addEventListener('click', () => loadQueue());
        el('moderation-filter')?.addEventListener('change', renderList);
        document.querySelectorAll('[data-moderation-filter]').forEach((button) => {
            button.addEventListener('click', () => {
                const select = el('moderation-filter');
                if (select) select.value = button.dataset.moderationFilter || '';
                renderList();
            });
        });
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
        el('owner-user-search')?.addEventListener('submit', (event) => {
            event.preventDefault();
            loadOwnerUsers(String(el('owner-user-query')?.value || '').trim());
        });
        el('staff-kyc-refresh')?.addEventListener('click', loadStaffKyc);
        el('owner-user-results')?.addEventListener('click', (event) => {
            const button = event.target.closest('button');
            const card = event.target.closest('[data-owner-user]');
            if (!button || !card) return;
            const userId = Number(card.dataset.ownerUser);
            if (button.dataset.ownerStatus) applyOwnerStatus(userId, button.dataset.ownerStatus);
            else if (button.dataset.ownerRevoke) revokeOwnerSessions(userId);
            else if (button.dataset.ownerRoleSet) applyOwnerRole(userId, button.dataset.ownerRoleSet);
        });
        el('staff-kyc-list')?.addEventListener('click', (event) => {
            const button = event.target.closest('[data-staff-kyc]');
            if (!button) return;
            reviewStaffKyc(Number(button.dataset.staffKycUser), button.dataset.staffKyc);
        });
        el('moderation-priority')?.addEventListener('change', () => {
            updateTicket({ priority: el('moderation-priority')?.value });
        });
        el('moderation-ticket-status')?.addEventListener('change', () => {
            updateTicket({ status: el('moderation-ticket-status')?.value });
        });
        el('moderation-assign')?.addEventListener('click', () => updateTicket({ assignedTo: 'me' }));
        el('moderation-unassign')?.addEventListener('click', () => updateTicket({ assignedTo: null }));
        el('moderation-close-ticket')?.addEventListener('click', () => updateTicket({ status: 'closed' }));
        el('moderation-quick-replies')?.addEventListener('click', (event) => {
            const button = event.target.closest('[data-quick-reply]');
            const text = el('moderation-reply-text');
            if (!button || !text) return;
            text.value = button.dataset.quickReply || '';
            text.focus();
        });
        el('moderation-note-form')?.addEventListener('submit', async (event) => {
            event.preventDefault();
            const note = String(el('moderation-note-text')?.value || '').trim();
            const status = el('moderation-note-status');
            if (!state.active?.reference || !note) {
                if (status) status.textContent = 'Write a note first.';
                return;
            }
            try {
                await api(`/api/staff/support/tickets/${encodeURIComponent(state.active.reference)}/note`, {
                    method: 'POST',
                    body: JSON.stringify({ note })
                });
                if (el('moderation-note-text')) el('moderation-note-text').value = '';
                if (status) status.textContent = 'Internal note saved. The player cannot see it.';
                await openTicket(state.active.reference, { silent: true });
            } catch (error) {
                if (status) status.textContent = error.message || 'Could not save that note.';
            }
        });
        window.addEventListener('hoodbits:accountTab', (event) => {
            if (event.detail === 'moderation' && state.access) loadQueue();
        });
        document.addEventListener('visibilitychange', () => {
            if (!document.hidden && state.access) loadQueue({ silent: true });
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
