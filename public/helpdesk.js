/**
 * Hoodbits support centre.
 *
 * The old widget was a chat-shaped form that sent one email and forgot it. This is a live
 * support desk: searchable topics, a ticket reference, a status, a request list, and a
 * thread that updates while it is open. A staff reply appears in the thread within a few
 * seconds; email is only an optional copy.
 *
 * The dialog is built here and injected into every page, so a page with a
 * `data-helpdesk-trigger` cannot disagree with the thing it opens.
 */
(function () {
    'use strict';

    const DIALOG_ID = 'helpdesk-dialog';
    const TOKEN_KEY = 'hoodbitsCasinoSession';
    const EMAIL_KEY = 'hoodbitsEmail';
    const STORAGE_KEY = 'hoodbitsSupportRequests';
    const DRAFT_KEY = 'hoodbitsSupportDraft';
    const COMPOSER_MAX = 150;
    const MAX_STORED = 20;

    const TOPICS = [
        {
            key: 'deposit',
            label: 'Deposits',
            title: 'A deposit is missing',
            description: 'Not credited, in the wrong wallet, or stuck confirming.',
            prompt: 'My deposit has not arrived in my wallet. ',
            icon: 'deposit'
        },
        {
            key: 'withdrawal',
            label: 'Withdrawals',
            title: 'A withdrawal is stuck',
            description: 'Pending, cancelled, or sent to the wrong place.',
            prompt: 'I need help with a withdrawal. ',
            icon: 'withdrawal'
        },
        {
            key: 'payment',
            label: 'Payments',
            title: 'A payment looks wrong',
            description: 'An amount, network, fee, or transaction does not match.',
            prompt: 'Something about a payment does not look right. ',
            icon: 'payment'
        },
        {
            key: 'account',
            label: 'Account',
            title: 'Sign-in and account',
            description: 'Access, email, linked accounts, or verification.',
            prompt: 'I need help with my account. ',
            icon: 'account'
        },
        {
            key: 'game',
            label: 'Games and bets',
            title: 'A bet or game result',
            description: 'A round, payout, or balance does not look right.',
            prompt: 'A game or bet result does not look right. ',
            icon: 'game'
        },
        {
            key: 'bonus',
            label: 'Bonuses',
            title: 'A bonus or reward',
            description: 'A reward, level, race, or promo did not apply.',
            prompt: 'I have a question about a bonus or reward. ',
            icon: 'bonus'
        },
        {
            key: 'responsible',
            label: 'Responsible gambling',
            title: 'Take a break or set a limit',
            description: 'Close your account, pause play, or set limits.',
            prompt: 'I would like help with a responsible gambling setting. ',
            icon: 'shield'
        },
        {
            key: 'security',
            label: 'Security',
            title: 'Report a security issue',
            description: 'A login you do not recognise or a suspected compromise.',
            prompt: 'I need to report a security issue with my account. ',
            icon: 'lock'
        },
        {
            key: 'other',
            label: 'Something else',
            title: 'Something else',
            description: 'Anything that does not fit the topics above.',
            prompt: '',
            icon: 'chat'
        }
    ];

    const FAQS = [
        {
            label: 'Where is my crypto deposit?',
            topic: 'deposit',
            prompt: 'I sent crypto to my deposit address and it has not appeared in my wallet. The transaction hash is: '
        },
        {
            label: 'Why is my withdrawal still pending?',
            topic: 'withdrawal',
            prompt: 'My withdrawal is still pending and I would like an update. The withdrawal reference is: '
        },
        {
            label: 'Which wallet will my crypto go into?',
            topic: 'deposit',
            prompt: 'I want to check which wallet a crypto deposit will be credited to. The coin and network were: '
        },
        {
            label: 'My deposit went to the wrong wallet',
            topic: 'deposit',
            prompt: 'My deposit was credited to the wrong wallet. The coin, amount and deposit reference are: '
        },
        {
            label: 'How do I verify my identity?',
            topic: 'account',
            prompt: 'I need help completing identity verification. '
        },
        {
            label: 'A withdrawal was sent to the wrong address',
            topic: 'withdrawal',
            prompt: 'A withdrawal was sent to an address I did not intend. Please do not create another request; here are the details: '
        }
    ];

    const ICONS = {
        deposit: '<path d="M12 3v12m0 0 4-4m-4 4-4-4M5 21h14"/>',
        withdrawal: '<path d="M12 21V9m0 0 4 4m-4-4-4 4M5 3h14"/>',
        payment: '<rect x="3" y="6" width="18" height="13" rx="2"/><path d="M3 10h18M7 15h4"/>',
        account: '<circle cx="12" cy="8" r="4"/><path d="M4 21c0-4 4-6 8-6s8 2 8 6"/>',
        game: '<rect x="4" y="5" width="16" height="14" rx="3"/><path d="M8 10h2m-1-1v2m5 0h.01M17 12h.01M8 15h8"/>',
        bonus: '<path d="M4 10h16v10H4zM2 7h20v3H2zM12 7v13M12 7c-3 0-4-1-4-2.5S9 3 10 4s2 3 2 3Zm0 0c3 0 4-1 4-2.5S15 3 14 4s-2 3-2 3Z"/>',
        shield: '<path d="M12 3 5 6v5c0 5 3 8 7 10 4-2 7-5 7-10V6l-7-3Z"/><path d="m9 12 2 2 4-4"/>',
        lock: '<rect x="4" y="10" width="16" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/>',
        chat: '<path d="M21 12a8 8 0 0 1-8 8H5l-2 2V12a9 9 0 1 1 18 0Z"/><path d="M8 12h.01M12 12h.01M16 12h.01"/>',
        search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-4-4"/>',
        arrow: '<path d="M7 17 17 7M8 7h9v9"/>',
        close: '<path d="m6 6 12 12M18 6 6 18"/>',
        plus: '<path d="M12 5v14M5 12h14"/>',
        check: '<path d="m5 12 4 4L19 6"/>'
    };

    let dialog = null;
    let body = null;
    let thread = null;
    let home = null;
    let requestsView = null;
    let composer = null;
    let messageInput = null;
    let emailInput = null;
    let subjectInput = null;
    let sendButton = null;
    let statusLine = null;
    let countLine = null;
    let topicLabel = null;
    let ticketChip = null;
    let wired = false;
    let submitting = false;
    let searchTerm = '';
    let activeTicket = null;
    let currentTopic = 'other';
    let view = 'home';
    // On the help home the topic cards are the call to action; the compose form only appears
    // once a topic is picked. It used to fill half the panel before the reader had chosen
    // anything, on top of the quick answers, which is what made the panel feel like a form
    // rather than a help center.
    let composing = false;
    let staffAccess = null;
    let staffTickets = [];
    let activeStaffTicket = null;
    let staffQuery = '';
    let liveTimer = null;
    let ticketSignature = '';
    let staffSignature = '';

    function icon(name, className = 'support-icon') {
        return `<svg class="${className}" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${ICONS[name] || ICONS.chat}</svg>`;
    }

    function escapeHtml(value) {
        return String(value ?? '').replace(/[&<>"']/g, (char) => ({
            '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
        }[char]));
    }

    function token() {
        try {
            const value = sessionStorage.getItem(TOKEN_KEY);
            return typeof value === 'string' && value.split('.').length === 3 ? value : null;
        } catch {
            return null;
        }
    }

    function rememberedEmail() {
        try {
            return sessionStorage.getItem(EMAIL_KEY) || localStorage.getItem('hoodbitsSupportEmail') || '';
        } catch {
            return '';
        }
    }

    function rememberEmail(value) {
        const email = String(value || '').trim();
        if (!email) return;
        try { localStorage.setItem('hoodbitsSupportEmail', email); } catch { /* storage disabled */ }
    }

    function topicFor(key) {
        return TOPICS.find((topic) => topic.key === key) || TOPICS[TOPICS.length - 1];
    }

    function formatDate(value) {
        const date = new Date(value || Date.now());
        if (Number.isNaN(date.getTime())) return '';
        return date.toLocaleString(undefined, {
            month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit'
        });
    }

    function readStored() {
        try {
            const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]');
            return Array.isArray(raw) ? raw.filter((entry) => entry && entry.reference) : [];
        } catch {
            return [];
        }
    }

    function writeStored(entries) {
        try {
            localStorage.setItem(STORAGE_KEY, JSON.stringify(entries.slice(0, MAX_STORED)));
        } catch { /* storage disabled: the current ticket still works in this tab */ }
    }

    function storedTicket(reference) {
        return readStored().find((entry) => entry.reference === reference) || null;
    }

    function saveTicket(ticket) {
        if (!ticket?.reference) return;
        const entries = readStored().filter((entry) => entry.reference !== ticket.reference);
        entries.unshift({
            reference: ticket.reference,
            accessToken: ticket.accessToken || storedTicket(ticket.reference)?.accessToken || null,
            subject: ticket.subject || 'Support request',
            topic: ticket.topic || currentTopic,
            priority: ticket.priority || 'normal',
            status: ticket.status || 'open',
            createdAt: ticket.createdAt || new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            messages: Array.isArray(ticket.messages) ? ticket.messages.slice(-20) : (storedTicket(ticket.reference)?.messages || []),
            lastMessage: ticket.lastMessage || ticket.messages?.at(-1)?.body || ''
        });
        writeStored(entries);
    }

    function setStatus(text, tone = '') {
        if (!statusLine) return;
        statusLine.textContent = text || '';
        statusLine.className = `support-compose-status${tone ? ` is-${tone}` : ''}`;
    }

    function setBusy(busy) {
        submitting = busy;
        if (sendButton) {
            sendButton.disabled = busy;
            sendButton.innerHTML = busy
                ? '<span class="support-spinner" aria-hidden="true"></span> Sending…'
                : `${icon('arrow', 'support-send-icon')} ${activeTicket ? 'Send reply' : 'Create request'}`;
        }
        if (messageInput) messageInput.disabled = busy;
    }

    function autoResize() {
        if (!messageInput) return;
        if (messageInput.scrollHeight <= messageInput.clientHeight) {
            messageInput.style.height = '';
            return;
        }
        messageInput.style.height = `${Math.min(messageInput.scrollHeight, COMPOSER_MAX)}px`;
    }

    function updateCount() {
        if (!messageInput || !countLine) return;
        const limit = Number(messageInput.getAttribute('maxlength')) || 2000;
        const remaining = limit - messageInput.value.length;
        countLine.textContent = remaining <= 0 ? 'Message is full' : `${remaining} characters left`;
        countLine.classList.toggle('is-warning', remaining > 0 && remaining <= 200);
    }

    function selectedTopic() {
        return topicFor(currentTopic);
    }

    function syncComposer() {
        const topic = selectedTopic();
        if (topicLabel) topicLabel.textContent = topic.label;
        if (ticketChip) {
            if (activeTicket) {
                ticketChip.hidden = false;
                ticketChip.innerHTML = `<span class="support-ticket-dot" aria-hidden="true"></span>${escapeHtml(activeTicket.reference)} · ${escapeHtml(activeTicket.status || 'open')}`;
            } else {
                ticketChip.hidden = true;
                ticketChip.textContent = '';
            }
        }
        if (subjectInput && !subjectInput.value.trim()) {
            subjectInput.value = topic.title;
        }
        const signedIn = Boolean(token());
        const emailField = emailInput?.closest('.support-field-email');
        if (emailField) emailField.hidden = signedIn;
        const subjectField = subjectInput?.closest('.support-field-subject');
        if (subjectField) subjectField.hidden = Boolean(activeTicket);
        if (composer) composer.classList.toggle('is-thread', Boolean(activeTicket));
        if (sendButton) {
            sendButton.innerHTML = `${icon('arrow', 'support-send-icon')} ${activeTicket ? 'Send reply' : 'Create request'}`;
        }
    }

    function buildDialog() {
        const element = document.createElement('dialog');
        element.className = 'dialog dialog-helpdesk support-dialog';
        element.id = DIALOG_ID;
        element.setAttribute('aria-labelledby', 'helpdesk-title');
        element.innerHTML = `
            <div class="support-shell">
                <aside class="support-rail">
                    <div class="support-rail-brand">
                        <span class="support-brand-mark" aria-hidden="true">HB</span>
                        <div>
                            <strong>Hoodbits</strong>
                            <span>Support center</span>
                        </div>
                    </div>

                    <label class="support-search">
                        ${icon('search', 'support-search-icon')}
                        <input type="search" id="helpdesk-search" placeholder="Search help" autocomplete="off" aria-label="Search help topics">
                    </label>

                    <nav class="support-nav" aria-label="Support sections">
                        <button type="button" class="support-nav-button is-active" data-support-view="home">
                            ${icon('chat')}<span>Help center</span>
                        </button>
                        <button type="button" class="support-nav-button" data-support-view="requests">
                            ${icon('payment')}<span>My requests</span>
                        </button>
                        <button type="button" class="support-nav-button" data-support-view="staff" id="helpdesk-staff-nav" hidden>
                            ${icon('shield')}<span>Support inbox</span>
                        </button>
                    </nav>

                    <div class="support-rail-note">
                        <span class="support-rail-note-icon" aria-hidden="true">◆</span>
                        <div>
                            <strong>Live support thread</strong>
                            <p>Keep this panel open and replies appear here. Include a transaction hash for payment issues.</p>
                        </div>
                    </div>

                    <div class="support-rail-secure">
                        ${icon('lock', 'support-lock-icon')}
                        <span>Your request is private to this account and the email you provide.</span>
                    </div>
                </aside>

                <section class="support-main">
                    <header class="support-head">
                        <div class="support-heading">
                            <span class="support-mobile-mark" aria-hidden="true">HB</span>
                            <div>
                                <p class="support-eyebrow">Hoodbits help center</p>
                                <h2 id="helpdesk-title">How can we help?</h2>
                            </div>
                        </div>
                        <div class="support-head-actions">
                            <button type="button" class="support-head-requests" data-support-view="requests">My requests</button>
                            <button type="button" class="support-close" data-support-close aria-label="Close support">
                                ${icon('close')}
                            </button>
                        </div>
                    </header>

                    <div class="support-body" id="helpdesk-body">
                        <div class="support-home" id="helpdesk-home">
                            <div class="support-home-intro">
                                <p class="support-eyebrow">Help center</p>
                                <h3>What do you need help with?</h3>
                                <p>Pick a topic to start a request. You’ll get a reference, a status and a thread you can come back to.</p>
                            </div>

                            <section class="support-section">
                                <div class="support-section-head">
                                    <h3>Choose a topic</h3>
                                    <span>Start a new request</span>
                                </div>
                                <div class="support-topic-grid" id="support-topic-grid"></div>
                            </section>

                            <section class="support-section">
                                <div class="support-section-head">
                                    <h3>Quick answers</h3>
                                    <span>Common questions</span>
                                </div>
                                <div class="support-faq-list" id="support-faq-list"></div>
                            </section>
                        </div>

                        <div class="support-ticket-view" id="helpdesk-ticket" hidden>
                            <div class="support-ticket-banner">
                                <div>
                                    <p class="support-eyebrow">Support request</p>
                                    <h3 id="helpdesk-ticket-title">Your request</h3>
                                </div>
                                <button type="button" class="support-new-button" data-support-new>
                                    ${icon('plus', 'support-new-icon')} New request
                                </button>
                            </div>
                            <div class="support-ticket-summary" id="helpdesk-ticket-summary"></div>
                            <div class="support-live-note" id="helpdesk-live-note"><span aria-hidden="true"></span> Live thread — staff replies appear here automatically</div>
                            <div class="support-thread" id="helpdesk-thread" role="log" aria-live="polite" aria-label="Support conversation"></div>
                        </div>

                        <div class="support-requests-view" id="helpdesk-requests" hidden>
                            <div class="support-ticket-banner">
                                <div>
                                    <p class="support-eyebrow">Your history</p>
                                    <h3>My requests</h3>
                                </div>
                                <button type="button" class="support-new-button" data-support-view="home">
                                    ${icon('plus', 'support-new-icon')} New request
                                </button>
                            </div>
                            <div class="support-requests-list" id="support-requests-list"></div>
                        </div>

                        <div class="support-staff-view" id="helpdesk-staff" hidden>
                            <div class="support-ticket-banner">
                                <div>
                                    <p class="support-eyebrow">Staff workspace</p>
                                    <h3>Support inbox</h3>
                                </div>
                                <button type="button" class="support-new-button" id="helpdesk-staff-refresh">
                                    ${icon('search', 'support-new-icon')} Refresh
                                </button>
                            </div>
                            <p class="support-staff-lead" id="helpdesk-staff-summary">Loading the queue…</p>
                            <div class="support-staff-grid">
                                <div class="support-staff-list" id="helpdesk-staff-list"></div>
                                <article class="support-staff-detail" id="helpdesk-staff-detail" hidden>
                                    <header class="support-staff-detail-head">
                                        <div>
                                            <span class="support-reference" id="helpdesk-staff-reference"></span>
                                            <h4 id="helpdesk-staff-subject">Request</h4>
                                            <p id="helpdesk-staff-customer"></p>
                                        </div>
                                        <span class="support-status" id="helpdesk-staff-status">open</span>
                                    </header>
                                    <div class="support-thread support-staff-thread" id="helpdesk-staff-thread" role="log" aria-live="polite"></div>
                                    <form class="support-staff-reply" id="helpdesk-staff-form">
                                        <label class="visually-hidden" for="helpdesk-staff-message">Reply to the player</label>
                                        <textarea class="support-textarea" id="helpdesk-staff-message" maxlength="5000" placeholder="Write a live reply to the player…" required></textarea>
                                        <div class="support-staff-reply-actions">
                                            <select class="support-input" id="helpdesk-staff-reply-status" aria-label="Status after replying">
                                                <option value="pending">Waiting on player</option>
                                                <option value="resolved">Resolved</option>
                                                <option value="closed">Closed</option>
                                            </select>
                                            <button class="support-send" type="submit" id="helpdesk-staff-send">${icon('arrow', 'support-send-icon')} Send live reply</button>
                                        </div>
                                        <p class="support-compose-status" id="helpdesk-staff-reply-status-text" role="status"></p>
                                    </form>
                                </article>
                            </div>
                        </div>
                    </div>

                    <div class="support-composer" id="helpdesk-composer-wrap">
                        <div class="support-composer-top">
                            <div class="support-context">
                                <span class="support-context-label">Topic</span>
                                <button type="button" class="support-topic-pill" data-support-view="home">
                                    <span id="helpdesk-topic-label">Something else</span>
                                    <span aria-hidden="true">Change</span>
                                </button>
                                <span class="support-ticket-chip" id="helpdesk-ticket-chip" hidden></span>
                            </div>
                            <span class="support-composer-response"><span class="support-live-dot" aria-hidden="true"></span> Live replies appear in this panel</span>
                        </div>

                        <form class="support-form" id="helpdesk-form" novalidate>
                            <div class="support-fields">
                                <label class="support-field support-field-email">
                                    <span>Email <small>(only used if you are signed out)</small></span>
                                    <input class="support-input" type="email" id="helpdesk-email" name="email" maxlength="254" autocomplete="email" placeholder="you@example.com">
                                </label>
                                <label class="support-field support-field-subject">
                                    <span>Subject</span>
                                    <input class="support-input" type="text" id="helpdesk-subject" name="subject" maxlength="200" autocomplete="off" placeholder="What is this about?">
                                </label>
                            </div>

                            <div class="support-message-box">
                                <label class="visually-hidden" for="helpdesk-message">Your message to support</label>
                                <textarea class="support-textarea" id="helpdesk-message" name="message" rows="2" maxlength="2000" placeholder="Describe what happened…" aria-describedby="helpdesk-count"></textarea>
                                <div class="support-compose-actions">
                                    <span class="support-count" id="helpdesk-count" aria-live="polite"></span>
                                    <button class="support-send" id="helpdesk-send" type="submit">
                                        ${icon('arrow', 'support-send-icon')} Send
                                    </button>
                                </div>
                            </div>
                            <p class="support-compose-status" id="helpdesk-status" role="status" aria-live="polite"></p>
                        </form>
                    </div>
                </section>
            </div>
        `;

        document.body.appendChild(element);
        return element;
    }

    function ensureDialog() {
        return document.getElementById(DIALOG_ID) || buildDialog();
    }

    function renderHome() {
        const filter = searchTerm.trim().toLowerCase();
        const topics = TOPICS.filter((topic) => !filter
            || topic.label.toLowerCase().includes(filter)
            || topic.title.toLowerCase().includes(filter)
            || topic.description.toLowerCase().includes(filter));

        const grid = document.getElementById('support-topic-grid');
        if (grid) {
            grid.replaceChildren(...topics.map((topic) => {
                const button = document.createElement('button');
                button.type = 'button';
                button.className = 'support-topic-card';
                button.dataset.supportTopic = topic.key;
                button.innerHTML = `
                    <span class="support-topic-icon">${icon(topic.icon)}</span>
                    <span class="support-topic-copy">
                        <strong>${escapeHtml(topic.title)}</strong>
                        <span>${escapeHtml(topic.description)}</span>
                    </span>
                    <span class="support-topic-arrow" aria-hidden="true">${icon('arrow')}</span>
                `;
                return button;
            }));
            if (topics.length === 0) {
                const empty = document.createElement('p');
                empty.className = 'support-empty';
                empty.textContent = 'No topic matches that search. Try a shorter word, or send a message below.';
                grid.append(empty);
            }
        }

        const faqList = document.getElementById('support-faq-list');
        if (faqList) {
            const faqs = FAQS.filter((faq) => !filter || faq.label.toLowerCase().includes(filter));
            faqList.replaceChildren(...faqs.map((faq) => {
                const button = document.createElement('button');
                button.type = 'button';
                button.className = 'support-faq';
                button.dataset.supportFaq = faq.label;
                button.innerHTML = `<span>${escapeHtml(faq.label)}</span><span aria-hidden="true">${icon('arrow')}</span>`;
                return button;
            }));
            if (faqs.length === 0 && filter) {
                const empty = document.createElement('p');
                empty.className = 'support-empty';
                empty.textContent = 'No quick answer matches. The message box below reaches a person.';
                faqList.append(empty);
            }
            faqList.hidden = faqs.length === 0 && !filter;
        }
    }

    function showView(next) {
        view = next;
        if (home) home.hidden = next !== 'home';
        if (body?.querySelector('#helpdesk-ticket')) body.querySelector('#helpdesk-ticket').hidden = next !== 'ticket';
        if (requestsView) requestsView.hidden = next !== 'requests';
        const staffView = document.getElementById('helpdesk-staff');
        if (staffView) staffView.hidden = next !== 'staff';
        if (composer) composer.hidden = next === 'requests' || next === 'staff'
            || (next === 'home' && !composing);
        document.querySelectorAll('[data-support-view]').forEach((control) => {
            control.classList.toggle('is-active', control.dataset.supportView === next && control.classList.contains('support-nav-button'));
        });
        const heading = document.getElementById('helpdesk-title');
        if (heading) {
            heading.textContent = next === 'requests' ? 'My requests'
                : next === 'ticket' ? 'Your request'
                    : next === 'staff' ? 'Support inbox'
                        : 'How can we help?';
        }
        if (next === 'requests') loadRequests();
        if (next === 'staff') { loadStaffTickets(); setTimeout(() => document.getElementById('helpdesk-staff-list')?.focus(), 30); }
        if (next === 'home') {
            renderHome();
            setTimeout(() => document.getElementById('helpdesk-search')?.focus(), 30);
        }
        if (next === 'ticket') {
            renderThread();
            setTimeout(() => messageInput?.focus(), 30);
        }
    }

    function renderThread() {
        if (!thread) return;
        if (!activeTicket) {
            thread.replaceChildren();
            return;
        }
        const messages = Array.isArray(activeTicket.messages) ? activeTicket.messages : [];
        const summary = document.getElementById('helpdesk-ticket-summary');
        const title = document.getElementById('helpdesk-ticket-title');
        if (title) title.textContent = activeTicket.subject || 'Your request';
        if (summary) {
            summary.innerHTML = `
                <span class="support-status support-status-${escapeHtml(activeTicket.status || 'open')}">${escapeHtml(activeTicket.status || 'open')}</span>
                <span class="support-reference">${escapeHtml(activeTicket.reference)}</span>
                <span class="support-summary-meta">${escapeHtml(topicFor(activeTicket.topic).label)} · ${escapeHtml(activeTicket.priority || 'normal')} priority</span>
                <span class="support-summary-meta">${messages.length} message${messages.length === 1 ? '' : 's'}</span>
            `;
        }

        const nodes = [];
        for (const message of messages) {
            const isSupport = String(message.author || message.role || '').toLowerCase() === 'support'
                || String(message.role || '').toLowerCase() === 'agent';
            const bubble = document.createElement('div');
            bubble.className = `support-message ${isSupport ? 'is-support' : 'is-player'}`;
            const who = document.createElement('span');
            who.className = 'support-message-who';
            who.textContent = isSupport ? 'Hoodbits Support' : 'You';
            const text = document.createElement('p');
            text.className = 'support-message-body';
            text.textContent = message.body || message.message || '';
            const when = document.createElement('span');
            when.className = 'support-message-time';
            when.textContent = formatDate(message.created_at || message.createdAt);
            bubble.append(who, text, when);
            nodes.push(bubble);
        }
        if (nodes.length === 0) {
            const empty = document.createElement('p');
            empty.className = 'support-empty';
            empty.textContent = 'No messages on this request yet.';
            nodes.push(empty);
        }
        if (activeTicket.status !== 'closed') {
            const note = document.createElement('div');
            note.className = 'support-system-note';
            note.innerHTML = `            <strong>This thread is live.</strong><span>Staff replies show up here without a refresh. You can add more details below.</span>`;
            nodes.push(note);
        }
        thread.replaceChildren(...nodes);
        thread.scrollTop = thread.scrollHeight;
    }

    function startRequest(topicKey, prompt = '') {
        activeTicket = null;
        composing = true;
        currentTopic = topicKey || 'other';
        const topic = selectedTopic();
        if (subjectInput) subjectInput.value = topic.title;
        if (messageInput) {
            messageInput.value = prompt || topic.prompt || '';
            messageInput.placeholder = topic.key === 'other'
                ? 'Describe what happened…'
                : `Describe the ${topic.label.toLowerCase()} issue…`;
        }
        syncComposer();
        showView('home');
        if (messageInput) {
            messageInput.focus();
            autoResize();
            updateCount();
            messageInput.setSelectionRange(messageInput.value.length, messageInput.value.length);
        }
        setStatus('');
    }

    function openTicket(ticket) {
        activeTicket = ticket;
        ticketSignature = playerThreadSignature(ticket);
        currentTopic = ticket.topic || currentTopic;
        if (subjectInput) subjectInput.value = ticket.subject || selectedTopic().title;
        if (messageInput) {
            messageInput.value = '';
            messageInput.placeholder = 'Add more details to this request…';
        }
        syncComposer();
        showView('ticket');
        updateCount();
        setStatus('');
    }

    function playerThreadSignature(ticket) {
        return `${ticket?.reference || ''}|${ticket?.status || ''}|${ticket?.updatedAt || ''}|${(ticket?.messages || []).length}`;
    }

    async function refreshPlayerThread() {
        if (!activeTicket?.reference) return;
        const session = token();
        try {
            const response = await fetch(`/api/support/tickets/${encodeURIComponent(activeTicket.reference)}/thread`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    Accept: 'application/json',
                    ...(session ? { Authorization: `Bearer ${session}` } : {})
                },
                credentials: 'same-origin',
                cache: 'no-store',
                body: JSON.stringify({ accessToken: activeTicket.accessToken || undefined })
            });
            if (!response.ok) return;
            const payload = await response.json().catch(() => ({}));
            const fresh = payload.ticket;
            if (!fresh) return;
            const next = { ...activeTicket, ...fresh, accessToken: activeTicket.accessToken || null };
            const signature = playerThreadSignature(next);
            if (signature === ticketSignature) return;
            ticketSignature = signature;
            activeTicket = next;
            saveTicket(activeTicket);
            if (view === 'ticket') renderThread();
        } catch {
            // The panel stays usable; the next live tick retries.
        }
    }

    async function refreshStaffLive() {
        if (!staffAccess) return;
        await loadStaffTickets({ silent: true });
        const reference = activeStaffTicket?.reference;
        if (!reference) return;
        try {
            const session = token();
            const response = await fetch(`/api/staff/support/tickets/${encodeURIComponent(reference)}`, {
                headers: { Authorization: `Bearer ${session}`, Accept: 'application/json' },
                credentials: 'same-origin',
                cache: 'no-store'
            });
            if (!response.ok) return;
            const payload = await response.json().catch(() => ({}));
            const ticket = payload.ticket;
            if (!ticket) return;
            const signature = `${ticket.reference}|${ticket.status}|${ticket.updatedAt}|${(ticket.messages || []).length}`;
            if (signature === staffSignature) return;
            staffSignature = signature;
            await openStaffTicket(reference, { silent: true });
        } catch { /* next tick */ }
    }

    function startLive() {
        if (liveTimer) return;
        liveTimer = setInterval(() => {
            if (!dialog?.open || document.hidden) return;
            if (view === 'ticket') refreshPlayerThread();
            else if (view === 'staff') refreshStaffLive();
        }, 3500);
    }

    function stopLive() {
        if (liveTimer) clearInterval(liveTimer);
        liveTimer = null;
    }

    async function loadRequests() {
        const list = document.getElementById('support-requests-list');
        if (!list) return;
        let entries = readStored();

        const session = token();
        if (session) {
            try {
                const response = await fetch('/api/support/tickets', {
                    headers: { Authorization: `Bearer ${session}`, Accept: 'application/json' },
                    credentials: 'same-origin'
                });
                if (response.ok) {
                    const payload = await response.json();
                    const serverTickets = Array.isArray(payload.tickets) ? payload.tickets : [];
                    for (const ticket of serverTickets) {
                        const local = entries.find((entry) => entry.reference === ticket.reference);
                        if (!local) {
                            entries.push({
                                reference: ticket.reference,
                                subject: ticket.subject,
                                topic: ticket.topic,
                                priority: ticket.priority,
                                status: ticket.status,
                                createdAt: ticket.createdAt,
                                updatedAt: ticket.updatedAt,
                                messages: [],
                                lastMessage: ticket.lastMessage || ''
                            });
                        } else {
                            local.status = ticket.status;
                            local.updatedAt = ticket.updatedAt || local.updatedAt;
                            local.lastMessage = ticket.lastMessage || local.lastMessage;
                        }
                    }
                }
            } catch {
                // The local list is still useful when the account request fails.
            }
        }

        entries.sort((a, b) => new Date(b.updatedAt || b.createdAt) - new Date(a.updatedAt || a.createdAt));
        if (entries.length === 0) {
            list.innerHTML = `
                <div class="support-empty-card">
                    <span class="support-empty-icon">${icon('chat')}</span>
                    <h4>No requests yet</h4>
                    <p>When you send one, its reference and status will appear here on this device. Signed-in requests follow your account.</p>
                    <button type="button" class="support-empty-action" data-support-view="home">Start a request</button>
                </div>
            `;
            return;
        }

        list.replaceChildren(...entries.map((entry) => {
            const card = document.createElement('button');
            card.type = 'button';
            card.className = 'support-request-card';
            card.dataset.supportTicket = entry.reference;
            card.innerHTML = `
                <span class="support-request-top">
                    <span class="support-status support-status-${escapeHtml(entry.status || 'open')}">${escapeHtml(entry.status || 'open')}</span>
                    <span class="support-request-reference">${escapeHtml(entry.reference)}</span>
                    <span class="support-request-date">${escapeHtml(formatDate(entry.updatedAt || entry.createdAt))}</span>
                </span>
                <strong>${escapeHtml(entry.subject || 'Support request')}</strong>
                <span class="support-request-preview">${escapeHtml(entry.lastMessage || 'Open this request to view the thread.')}</span>
                <span class="support-request-foot">${escapeHtml(topicFor(entry.topic).label)} · ${escapeHtml(entry.priority || 'normal')} priority <span aria-hidden="true">→</span></span>
            `;
            return card;
        }));
    }

    async function openRequest(reference) {
        const local = storedTicket(reference);
        let ticket = local;
        const session = token();
        if (session && (!ticket || !Array.isArray(ticket.messages) || ticket.messages.length === 0)) {
            try {
                const response = await fetch(`/api/support/tickets/${encodeURIComponent(reference)}`, {
                    headers: { Authorization: `Bearer ${session}`, Accept: 'application/json' },
                    credentials: 'same-origin'
                });
                if (response.ok) {
                    const payload = await response.json();
                    ticket = {
                        ...(local || {}),
                        ...payload.ticket,
                        accessToken: local?.accessToken || null,
                        messages: payload.ticket.messages || []
                    };
                }
            } catch {
                // Fall back to the local copy below.
            }
        }
        if (!ticket) {
            setStatus('That request could not be opened on this device. Sign in to reload it from your account.', 'error');
            return;
        }
        saveTicket(ticket);
        openTicket(ticket);
    }

    async function loadStaffAccess() {
        const session = token();
        if (!session) return false;
        try {
            const response = await fetch('/api/user/moderation/access', {
                headers: { Authorization: `Bearer ${session}`, Accept: 'application/json' },
                credentials: 'same-origin'
            });
            if (!response.ok) return false;
            const access = await response.json();
            staffAccess = access?.isStaff ? access : null;
        } catch {
            staffAccess = null;
        }
        const nav = document.getElementById('helpdesk-staff-nav');
        if (nav) nav.hidden = !staffAccess;
        if (staffAccess && dialog) dialog.classList.add('support-dialog-staff');
        return Boolean(staffAccess);
    }

    function renderStaffList() {
        const list = document.getElementById('helpdesk-staff-list');
        if (!list) return;
        if (staffTickets.length === 0) {
            list.innerHTML = '<p class="support-empty">No requests in the queue.</p>';
            return;
        }
        list.innerHTML = staffTickets.map((ticket) => `
            <button type="button" class="support-staff-card${activeStaffTicket?.reference === ticket.reference ? ' is-active' : ''}"
                    data-staff-ticket="${escapeHtml(ticket.reference)}">
                <span class="support-request-top">
                    <span class="support-status support-status-${escapeHtml(ticket.status)}">${escapeHtml(ticket.status)}</span>
                    <span class="support-request-reference">${escapeHtml(ticket.reference)}</span>
                    <span class="support-request-date">${escapeHtml(formatDate(ticket.updatedAt || ticket.createdAt))}</span>
                </span>
                <strong>${escapeHtml(ticket.subject || 'Support request')}</strong>
                <span class="support-request-preview">${escapeHtml(ticket.lastMessage || 'No messages yet.')}</span>
                <span class="support-request-foot">${escapeHtml(ticket.name || 'Player')} · ${escapeHtml(ticket.email || '')} <span aria-hidden="true">→</span></span>
            </button>
        `).join('');
    }

    async function loadStaffTickets(options = {}) {
        const session = token();
        const summary = document.getElementById('helpdesk-staff-summary');
        if (!session || !staffAccess) return;
        if (summary && !options.silent) summary.textContent = 'Loading the queue…';
        try {
            const response = await fetch(`/api/staff/support/tickets${staffQuery ? `?q=${encodeURIComponent(staffQuery)}` : ''}`, {
                headers: { Authorization: `Bearer ${session}`, Accept: 'application/json' },
                credentials: 'same-origin'
            });
            const payload = await response.json().catch(() => ({}));
            if (!response.ok) throw new Error(payload.error || 'Could not load the queue.');
            staffTickets = Array.isArray(payload.tickets) ? payload.tickets : [];
            renderStaffList();
            if (summary) summary.textContent = staffTickets.length
                ? `${staffTickets.length} request${staffTickets.length === 1 ? '' : 's'} in the queue. Live replies enabled.`
                : 'The queue is empty. New requests appear here automatically.';
        } catch (error) {
            if (summary) summary.textContent = error.message || 'Could not load the queue.';
        }
    }

    function renderStaffThread(ticket) {
        const threadNode = document.getElementById('helpdesk-staff-thread');
        if (!threadNode) return;
        const messages = Array.isArray(ticket.messages) ? ticket.messages : [];
        if (messages.length === 0) {
            threadNode.innerHTML = '<p class="support-empty">No messages on this request yet.</p>';
            return;
        }
        threadNode.innerHTML = messages.map((message) => {
            const isNote = String(message.author || '').toLowerCase() === 'note';
            const isSupport = String(message.author || '').toLowerCase() === 'support';
            const who = isNote
                ? `Internal note · ${message.staffName || 'Staff'}`
                : (isSupport ? (message.staffName || 'Hoodbits Support') : (ticket.name || 'Player'));
            return `
                <div class="support-message ${isNote ? 'is-note' : (isSupport ? 'is-support' : 'is-player')}">
                    <span class="support-message-who">${escapeHtml(who)}</span>
                    <p class="support-message-body">${escapeHtml(message.body || message.message || '')}</p>
                    <span class="support-message-time">${escapeHtml(formatDate(message.createdAt || message.created_at))}</span>
                </div>`;
        }).join('');
        threadNode.scrollTop = threadNode.scrollHeight;
    }

    async function openStaffTicket(reference, options = {}) {
        const session = token();
        if (!session || !reference) return;
        try {
            const response = await fetch(`/api/staff/support/tickets/${encodeURIComponent(reference)}`, {
                headers: { Authorization: `Bearer ${session}`, Accept: 'application/json' },
                credentials: 'same-origin'
            });
            const payload = await response.json().catch(() => ({}));
            if (!response.ok) throw new Error(payload.error || 'Could not open that request.');
            const ticket = payload.ticket;
            activeStaffTicket = ticket;
            staffSignature = `${ticket.reference}|${ticket.status}|${ticket.updatedAt}|${(ticket.messages || []).length}`;
            const detail = document.getElementById('helpdesk-staff-detail');
            if (detail) detail.hidden = false;
            const ref = document.getElementById('helpdesk-staff-reference');
            if (ref) ref.textContent = ticket.reference;
            const subject = document.getElementById('helpdesk-staff-subject');
            if (subject) subject.textContent = ticket.subject || 'Support request';
            const customer = document.getElementById('helpdesk-staff-customer');
            if (customer) customer.textContent = [ticket.name, ticket.email, ticket.accountUsername ? `@${ticket.accountUsername}` : ''].filter(Boolean).join(' · ');
            const status = document.getElementById('helpdesk-staff-status');
            if (status) { status.textContent = ticket.status; status.className = `support-status support-status-${ticket.status}`; }
            const select = document.getElementById('helpdesk-staff-reply-status');
            if (select && ['pending', 'resolved', 'closed'].includes(ticket.status)) select.value = ticket.status;
            renderStaffThread(ticket);
            renderStaffList();
            if (!options.silent) document.getElementById('helpdesk-staff-message')?.focus();
        } catch (error) {
            const summary = document.getElementById('helpdesk-staff-summary');
            if (summary) summary.textContent = error.message || 'Could not open that request.';
        }
    }

    async function sendStaffReply(event) {
        event.preventDefault();
        const session = token();
        const input = document.getElementById('helpdesk-staff-message');
        const statusLineNode = document.getElementById('helpdesk-staff-reply-status-text');
        const button = document.getElementById('helpdesk-staff-send');
        const message = String(input?.value || '').trim();
        if (!session || !activeStaffTicket?.reference) return;
        if (!message) {
            if (statusLineNode) statusLineNode.textContent = 'Write a reply first.';
            input?.focus();
            return;
        }
        if (button) { button.disabled = true; button.textContent = 'Sending…'; }
        try {
            const response = await fetch(`/api/staff/support/tickets/${encodeURIComponent(activeStaffTicket.reference)}/reply`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session}` },
                credentials: 'same-origin',
                body: JSON.stringify({
                    message,
                    status: document.getElementById('helpdesk-staff-reply-status')?.value || 'pending',
                    notifyEmail: false
                })
            });
            const payload = await response.json().catch(() => ({}));
            if (!response.ok) throw new Error(payload.error || 'The reply could not be sent.');
            if (input) input.value = '';
            if (activeStaffTicket) {
                activeStaffTicket = {
                    ...activeStaffTicket,
                    status: payload.status || activeStaffTicket.status,
                    updatedAt: new Date().toISOString(),
                    messages: [...(activeStaffTicket.messages || []), {
                        author: 'support',
                        body: message,
                        createdAt: new Date().toISOString(),
                        staffName: staffAccess?.isOwner ? 'Owner' : 'Hoodbits Support'
                    }]
                };
                staffSignature = `${activeStaffTicket.reference}|${activeStaffTicket.status}|${activeStaffTicket.updatedAt}|${(activeStaffTicket.messages || []).length}`;
                renderStaffThread(activeStaffTicket);
            }
            if (statusLineNode) {
                statusLineNode.className = 'support-compose-status is-success';
                statusLineNode.textContent = 'Sent live. The player sees it in their support panel.';
            }
            await loadStaffTickets({ silent: true });
            await openStaffTicket(activeStaffTicket.reference, { silent: true });
        } catch (error) {
            if (statusLineNode) {
                statusLineNode.className = 'support-compose-status is-error';
                statusLineNode.textContent = error.message || 'The reply could not be sent.';
            }
        } finally {
            if (button) { button.disabled = false; button.innerHTML = `${icon('arrow', 'support-send-icon')} Send reply`; }
        }
    }

    function validateEmail(value) {
        return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(value || '').trim());
    }

    async function send(event) {
        event.preventDefault();
        if (submitting) return;
        const message = String(messageInput?.value || '').trim();
        const session = token();
        // Email is how an anonymous visitor gets a reference and a copy. A signed-in account
        // already has an identity on the ticket, so the support panel no longer asks for an
        // address or makes it a gate on sending a live message.
        const typedEmail = String(emailInput?.value || '').trim();
        const email = typedEmail || (session ? `account-${session.slice(-12)}@players.hoodbits.local` : '');
        const subject = String(subjectInput?.value || '').trim() || selectedTopic().title;
        if (!message) {
            setStatus('Write your message first.', 'error');
            messageInput?.focus();
            return;
        }
        if (!session && !validateEmail(email)) {
            setStatus('Add an email address so we can keep you updated.', 'error');
            emailInput?.focus();
            return;
        }

        if (typedEmail) rememberEmail(typedEmail);
        setBusy(true);
        setStatus(activeTicket ? 'Adding your details…' : 'Creating your request…');

        try {
            if (activeTicket) {
                const response = await fetch(`/api/support/tickets/${encodeURIComponent(activeTicket.reference)}/messages`, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        ...(session ? { Authorization: `Bearer ${session}` } : {})
                    },
                    body: JSON.stringify({
                        message,
                        accessToken: activeTicket.accessToken || undefined
                    })
                });
                const result = await response.json().catch(() => ({}));
                if (!response.ok) throw new Error(result.error || 'Your reply could not be sent.');
                const messages = [...(activeTicket.messages || []), {
                    author: 'player', body: message, created_at: new Date().toISOString()
                }];
                activeTicket = { ...activeTicket, messages, updatedAt: new Date().toISOString() };
                saveTicket(activeTicket);
                clearDraft();
                renderThread();
                messageInput.value = '';
                autoResize();
                updateCount();
                setStatus(`Added to ${activeTicket.reference}. Staff see it live in the support queue.`, 'success');
            } else {
                const response = await fetch('/api/contact', {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        ...(session ? { Authorization: `Bearer ${session}` } : {})
                    },
                    body: JSON.stringify({
                        name: session
                            ? (rememberedEmail().split('@')[0] || 'Player')
                            : (email.split('@')[0] || 'Player'),
                        email,
                        subject,
                        topic: currentTopic,
                        message
                    })
                });
                const result = await response.json().catch(() => ({}));
                if (!response.ok) throw new Error(result.error || 'Your request could not be sent.');

                const created = result.ticket;
                activeTicket = {
                    ...created,
                    messages: [{ author: 'player', body: message, created_at: new Date().toISOString() }]
                };
                currentTopic = created.topic || currentTopic;
                saveTicket(activeTicket);
                clearDraft();
                if (subjectInput) subjectInput.value = created.subject || subject;
                showView('ticket');
                syncComposer();
                renderThread();
                messageInput.value = '';
                messageInput.placeholder = 'Add more details to this request…';
                autoResize();
                updateCount();
                setStatus(`Request ${created.reference} is live. Keep this panel open for a reply.`, 'success');
            }
        } catch (error) {
            setStatus(error.message || 'That did not send. Your message is still in the box.', 'error');
        } finally {
            setBusy(false);
            messageInput?.focus();
        }
    }

    function bind() {
        if (wired || !dialog) return;
        wired = true;

        dialog.addEventListener('click', (event) => {
            const close = event.target.closest('[data-support-close]');
            if (close) {
                dialog.close();
                return;
            }
            const viewButton = event.target.closest('[data-support-view]');
            if (viewButton) {
                const next = viewButton.dataset.supportView;
                if (next === 'home') {
                    activeTicket = null;
                    composing = false;
                    if (messageInput) {
                        messageInput.value = '';
                        messageInput.placeholder = 'Describe what happened…';
                    }
                    if (subjectInput) subjectInput.value = selectedTopic().title;
                    setStatus('');
                }
                showView(next);
                return;
            }
            const topic = event.target.closest('[data-support-topic]');
            if (topic) {
                startRequest(topic.dataset.supportTopic);
                return;
            }
            const faq = event.target.closest('[data-support-faq]');
            if (faq) {
                const item = FAQS.find((entry) => entry.label === faq.dataset.supportFaq);
                if (item) startRequest(item.topic, item.prompt);
                return;
            }
            const newRequest = event.target.closest('[data-support-new]');
            if (newRequest) {
                activeTicket = null;
                composing = true;
                if (messageInput) messageInput.value = '';
                setStatus('');
                showView('home');
                return;
            }
            const request = event.target.closest('[data-support-ticket]');
            if (request) {
                openRequest(request.dataset.supportTicket);
                return;
            }
            const staffTicket = event.target.closest('[data-staff-ticket]');
            if (staffTicket) {
                openStaffTicket(staffTicket.dataset.staffTicket);
                return;
            }
            if (event.target === dialog) dialog.close();
        });

        dialog.querySelector('#helpdesk-staff-refresh')?.addEventListener('click', loadStaffTickets);
        dialog.querySelector('#helpdesk-staff-form')?.addEventListener('submit', sendStaffReply);

        dialog.querySelector('#helpdesk-search')?.addEventListener('input', (event) => {
            searchTerm = event.target.value || '';
            renderHome();
        });

        dialog.querySelector('#helpdesk-form')?.addEventListener('submit', send);

        messageInput?.addEventListener('input', () => {
            autoResize();
            updateCount();
            saveDraft();
        });

        emailInput?.addEventListener('input', () => {
            rememberEmail(emailInput.value);
            saveDraft();
        });
        subjectInput?.addEventListener('input', saveDraft);

        dialog.addEventListener('close', () => {
            if (messageInput) messageInput.style.height = '';
            stopLive();
        });
    }

    function saveDraft() {
        try {
            localStorage.setItem(DRAFT_KEY, JSON.stringify({
                email: emailInput?.value || '',
                subject: subjectInput?.value || '',
                message: messageInput?.value || '',
                topic: currentTopic
            }));
        } catch { /* storage disabled */ }
    }

    function clearDraft() {
        try { localStorage.removeItem(DRAFT_KEY); } catch { /* storage disabled */ }
    }

    function readDraft() {
        try {
            const draft = JSON.parse(localStorage.getItem(DRAFT_KEY) || 'null');
            return draft && typeof draft === 'object' ? draft : null;
        } catch {
            return null;
        }
    }

    async function open() {
        dialog = ensureDialog();
        body = dialog.querySelector('#helpdesk-body');
        thread = dialog.querySelector('#helpdesk-thread');
        home = dialog.querySelector('#helpdesk-home');
        requestsView = dialog.querySelector('#helpdesk-requests');
        composer = dialog.querySelector('#helpdesk-composer-wrap');
        messageInput = dialog.querySelector('#helpdesk-message');
        emailInput = dialog.querySelector('#helpdesk-email');
        subjectInput = dialog.querySelector('#helpdesk-subject');
        sendButton = dialog.querySelector('#helpdesk-send');
        statusLine = dialog.querySelector('#helpdesk-status');
        countLine = dialog.querySelector('#helpdesk-count');
        topicLabel = dialog.querySelector('#helpdesk-topic-label');
        ticketChip = dialog.querySelector('#helpdesk-ticket-chip');

        bind();

        // A fresh open starts on the topics, not on the last compose form that was left behind.
        if (!dialog.open) composing = false;

        const draft = readDraft();
        if (emailInput && !emailInput.value.trim()) {
            emailInput.value = rememberedEmail() || draft?.email || '';
        }
        if (subjectInput && !subjectInput.value.trim()) {
            subjectInput.value = draft?.subject || selectedTopic().title;
        }
        if (messageInput && !messageInput.value.trim() && draft?.message) {
            messageInput.value = draft.message;
        }
        if (draft?.topic && !activeTicket) currentTopic = draft.topic;

        syncComposer();
        updateCount();
        autoResize();
        setStatus('');

        const isStaff = await loadStaffAccess();
        if (isStaff) showView('staff');
        else if (activeTicket) showView('ticket');
        else showView('home');

        if (!dialog.open) dialog.showModal();
        startLive();
        if (isStaff) document.getElementById('helpdesk-staff-list')?.focus();
        else if (activeTicket) messageInput?.focus();
        else document.getElementById('helpdesk-search')?.focus();
    }

    /**
     * Owners and moderators answer support from the moderation tab, so the floating
     * "Support" button on every page was a second inbox that only ever pointed at
     * themselves. It is hidden for them -- and removed immediately if the staff answer
     * arrives after the launcher was built, which is the usual order on a fresh load.
     */
    let staffLauncherBlocked = false;
    window.addEventListener('hoodbits:staffAccess', () => {
        staffLauncherBlocked = true;
        document.getElementById('helpdesk-launcher')?.remove();
        document.body.classList.remove('has-helpdesk');
    });

    function isStaffAccount() {
        if (staffLauncherBlocked) return true;
        if (document.body.classList.contains('is-staff')) return true;
        const moderationTab = document.getElementById('account-tab-moderation');
        return Boolean(moderationTab && !moderationTab.hidden);
    }

    function ensureLauncher() {
        if (isStaffAccount()) {
            document.getElementById('helpdesk-launcher')?.remove();
            document.body.classList.remove('has-helpdesk');
            return;
        }
        if (document.getElementById('helpdesk-launcher')) return;
        const launcher = document.createElement('div');
        launcher.className = 'helpdesk-launcher';
        launcher.id = 'helpdesk-launcher';
        launcher.innerHTML = `
            <button type="button" class="helpdesk-launcher-button" aria-label="Open Hoodbits support"
                    data-helpdesk-trigger>
                <span class="helpdesk-launcher-icon" aria-hidden="true">
                    <svg viewBox="0 0 24 24" fill="none">
                        <path d="M20.6 11.6a8.6 8.6 0 0 1-9.2 8.5 9.7 9.7 0 0 1-3.2-.6L3.4 21l1.6-4.9a8.5 8.5 0 0 1-1.6-4.5 8.6 8.6 0 0 1 9.2-8.5 8.6 8.6 0 0 1 8 8.5Z" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round"/>
                        <path d="M8.3 11.7h.01M12 11.7h.01M15.7 11.7h.01" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"/>
                    </svg>
                </span>
                <span class="helpdesk-launcher-label" aria-hidden="true">Support</span>
                <span class="helpdesk-launcher-live" aria-hidden="true"></span>
            </button>
        `;
        document.body.classList.add('has-helpdesk');
        document.body.appendChild(launcher);
    }

    /**
     * The "Need a hand?" strip above the footer.
     *
     * One place, on every page that has a footer, rather than the same card rewritten into a
     * dozen documents. It sits immediately before `<footer>` and not inside it: the footer is a
     * grid of link columns, and a support card in one of those tracks is what made the footer
     * look out of alignment on a phone.
     */
    function ensurePreFooterSupport() {
        const footer = document.querySelector('.site-footer');
        if (!footer || document.getElementById('support-prefooter')) return;
        // The help desk already has a permanent launcher, so the strip is only for the two
        // kinds of page where it earns its space: the home page, where it introduces support,
        // and the legal policies, which are the pages a reader lands on from a search and
        // where the footer is the only navigation they have. Everywhere else it repeated the
        // launcher and pushed the footer down.
        const path = (window.location.pathname.replace(/\/+$/, '') || '/').toLowerCase();
        const legal = new Set(['/terms', '/privacy', '/cookies', '/aml', '/kyc']);
        if (path !== '/' && path !== '/home.html' && !legal.has(path)) return;
        const section = document.createElement('section');
        section.className = 'support-prefooter';
        section.id = 'support-prefooter';
        section.setAttribute('aria-labelledby', 'support-prefooter-title');
        section.innerHTML = `
            <div class="support-prefooter-copy">
                <span class="support-prefooter-icon" aria-hidden="true">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 13v-2a8 8 0 0 1 16 0v2"/><rect x="3" y="12" width="4" height="7" rx="2"/><rect x="17" y="12" width="4" height="7" rx="2"/><path d="M17 20h-5"/></svg>
                </span>
                <div>
                    <h2 id="support-prefooter-title">Need a hand?</h2>
                    <p>Support can see the same transaction you can. Open a ticket from the help desk, or send a message.</p>
                </div>
            </div>
            <div class="support-prefooter-actions">
                <button type="button" class="button button-accent" data-helpdesk-trigger>Help desk</button>
                <button type="button" class="button button-ghost" data-contact-trigger>Contact</button>
            </div>`;
        footer.before(section);
    }

    document.addEventListener('DOMContentLoaded', () => {
        ensureLauncher();
        ensurePreFooterSupport();
        document.addEventListener('click', (event) => {
            const trigger = event.target.closest('[data-helpdesk-trigger]');
            if (!trigger) return;
            event.preventDefault();
            open();
        });
    });

    window.HoodbitsSupport = { open };
})();
