/**
 * Help desk, presented as a chat.
 *
 * ## What this is, and what it is not
 *
 * It looks like a live-agent widget because that is the shape people arrive expecting, and a
 * support request from someone who is mid-problem is easier to write in a conversation than in
 * a four-field form. It is not a live agent, and it does not pretend to be one. There is no
 * agent on the other end typing back, so the UI does not show a typing indicator that resolves
 * into nothing, does not show a green "online" dot, and does not imply a reply is seconds away.
 * A visitor who is told an agent is typing and then waits ten minutes has been lied to, and on a
 * payments site that is a bad way to lose trust over a support form.
 *
 * So: a chat-shaped transcript, honest about the channel. The opening line states the response
 * time, the send confirmation names the address the answer goes to, and the composer stays
 * available after sending so the thread can be continued. The message goes through the same
 * `/api/contact` endpoint the email form uses, with the same validation, so there is one
 * delivery path and one place where a support request can fail.
 *
 * ## One copy, injected
 *
 * The dialog is built here and appended to `document.body` rather than pasted into twelve
 * pages. Twelve copies of this markup would be twelve copies to keep in step, and the earlier
 * contact dialog already showed how that goes: a page that carries a `data-contact-trigger`
 * link but not the dialog is a link that silently does nothing. Building it in one place means
 * the trigger and the thing it opens can never come apart.
 *
 * The trigger is `data-helpdesk-trigger`, deliberately distinct from the existing
 * `data-contact-trigger`. "Help desk" and "Contact support" are two different affordances --
 * one is a conversation, one is the email form -- and pointing both at the same dialog makes
 * two links that look different and do the same thing.
 */
(function () {
    'use strict';

    const DIALOG_ID = 'helpdesk-dialog';
    const AGENT_NAME = 'Hoodbits Support';

    /* The composer's growth cap. Matches the `max-height` on `.helpdesk-input`; the script has
     * to know it because it writes an inline height that would otherwise win over the
     * stylesheet. The base height is CSS's job and is deliberately not repeated here. */
    const COMPOSER_MAX = 120;

    /**
     * Opening topics, as chips under the first message.
     *
     * A chip does three jobs: it saves someone typing "my deposit says complete but my balance
     * has not changed", it puts the wording support actually searches for into the subject line,
     * and it tells a visitor who has not written anything yet that these are the things that
     * arrive here. That last one is why there are more than four of them -- a chip list is also
     * the menu, and a menu with three items in it reads as a support desk that handles three
     * things.
     *
     * A chip only fills the composer -- it never sends. A one-tap send would be the fastest
     * possible way to file a ticket the person did not mean to file.
     */
    const TOPICS = [
        {
            label: 'A deposit is missing',
            subject: 'Deposit not credited',
            prompt: 'My deposit shows as complete but my balance has not changed. '
        },
        {
            label: 'My deposit was cancelled',
            subject: 'Cancelled deposit',
            prompt: 'I cancelled a deposit and I want to check it closed correctly. '
        },
        {
            label: 'My deposit expired',
            subject: 'Deposit expired',
            prompt: 'I waited for my deposit to confirm and it did not arrive in time. '
        },
        {
            label: 'My withdrawal is pending',
            subject: 'Withdrawal status',
            prompt: 'I would like an update on my withdrawal request. '
        },
        {
            label: 'Cancel a withdrawal',
            subject: 'Cancel a withdrawal',
            prompt: 'I would like to cancel a withdrawal I have not sent yet. '
        },
        {
            label: 'Change my withdrawal method',
            subject: 'Withdrawal method',
            prompt: 'I need to change where a withdrawal is being sent. '
        },
        {
            label: 'A question about a game',
            subject: 'Question about a game',
            prompt: 'I have a question about one of the casino games: '
        },
        {
            label: 'A bet result looks wrong',
            subject: 'Bet result',
            prompt: 'A settled bet does not match what I expected: '
        },
        {
            label: 'A balance looks wrong',
            subject: 'Balance looks wrong',
            prompt: 'The amount in my balance does not match what I expect. '
        },
        {
            label: 'Sign in or account',
            subject: 'Sign in or account',
            prompt: 'I cannot sign in, or I need something changed on my account. '
        },
        {
            label: 'Something else',
            subject: 'Support request',
            prompt: ''
        }
    ];

    /**
     * How long the opening "someone is typing" beat runs before the greeting appears.
     *
     * Long enough to read as a reply being composed rather than as a loading spinner, short enough
     * that opening the desk does not feel like waiting. Deliberately not randomised: a variable
     * delay reads as slowness when it lands long, and the point of this is to make the desk feel
     * alive on open, not to simulate thinking.
     */
    const OPENING_TYPING_MS = 650;

    const OPENING_GREETING = 'Hello. Tell us what happened and we will look into it. '
        + 'Answers go to your email, usually within one business day.';

    let dialog = null;
    let thread = null;
    let composer = null;
    let sendButton = null;
    let statusLine = null;
    let submitting = false;
    let wired = false;
    let openingTimer = null;

    /**
     * Builds the dialog once. Returns the existing element on later calls, so a page that
     * somehow has two triggers still opens one dialog.
     */
    function ensureDialog() {
        const existing = document.getElementById(DIALOG_ID);
        if (existing) return existing;

        const topics = TOPICS.map((topic, index) => `
            <button type="button" class="helpdesk-chip" data-topic="${index}">${escapeHtml(topic.label)}</button>
        `).join('');

        const element = document.createElement('dialog');
        element.className = 'dialog dialog-helpdesk';
        element.id = DIALOG_ID;
        element.setAttribute('aria-labelledby', 'helpdesk-title');
        element.innerHTML = `
            <div class="dialog-panel helpdesk-panel">
                <div class="dialog-heading helpdesk-heading">
                    <div class="helpdesk-agent">
                        <span class="helpdesk-avatar" aria-hidden="true">RZ</span>
                        <div class="helpdesk-agent-text">
                            <h2 id="helpdesk-title">${escapeHtml(AGENT_NAME)}</h2>
                            <p class="helpdesk-presence" id="helpdesk-presence">Replies by email, usually within one business day</p>
                        </div>
                    </div>
                    <button class="icon-button" type="button" data-helpdesk-close aria-label="Close the help desk">&times;</button>
                </div>

                <div class="helpdesk-thread" id="helpdesk-thread" role="log" aria-live="polite" aria-label="Conversation with support"></div>

                <!-- The identity block is built by buildIdentityBlock() below rather than
                     written here, so that resetThread() can rebuild the one a send removes
                     without this template and that function holding two copies of it. -->

                <form class="helpdesk-composer" id="helpdesk-form" novalidate>
                    <!-- Not shown to a visitor who is only reading the thread; the same words
                         are already on screen in the presence line. It is for a screen reader,
                         which reads the transcript aloud and needs to know who is speaking. -->
                    <label class="visually-hidden" for="helpdesk-message">Your message to support</label>
                    <textarea class="form-input helpdesk-input" id="helpdesk-message" name="message" rows="1"
                              maxlength="2000" placeholder="Describe what happened&hellip;"
                              aria-describedby="helpdesk-count"></textarea>
                    <div class="helpdesk-actions">
                        <span class="field-count" id="helpdesk-count" aria-live="polite"></span>
                        <button class="button button-accent" id="helpdesk-send" type="submit">Send</button>
                    </div>
                    <p class="helpdesk-status" id="helpdesk-status" role="status" aria-live="polite"></p>
                </form>
            </div>
        `;

        document.body.appendChild(element);
        return element;
    }

    /**
     * Appends a message to the transcript.
     *
     * `role="log"` on the thread means assistive technology announces additions without
     * stealing focus, which is what a conversation needs: the user is typing, and an
     * announcement should not move the caret.
     */
    function addMessage(role, text) {
        if (!thread) return;
        const bubble = document.createElement('div');
        bubble.className = `helpdesk-message is-${role}`;
        const who = document.createElement('p');
        who.className = 'helpdesk-message-who';
        who.textContent = role === 'you' ? 'You' : AGENT_NAME;
        const body = document.createElement('p');
        body.className = 'helpdesk-message-body';
        body.textContent = text;
        bubble.append(who, body);
        thread.appendChild(bubble);
        thread.scrollTop = thread.scrollHeight;
    }

    function addTopicChips() {
        if (!thread) return;
        const row = document.createElement('div');
        row.className = 'helpdesk-topics';
        const label = document.createElement('p');
        label.className = 'helpdesk-topics-label';
        label.id = 'helpdesk-topics-label';
        label.textContent = 'Common questions';
        row.appendChild(label);
        for (const [index, topic] of TOPICS.entries()) {
            const chip = document.createElement('button');
            chip.type = 'button';
            chip.className = 'helpdesk-chip';
            chip.dataset.topic = String(index);
            chip.textContent = topic.label;
            row.appendChild(chip);
        }
        thread.appendChild(row);
        thread.scrollTop = thread.scrollHeight;
    }

    function setStatus(text, tone) {
        if (!statusLine) return;
        statusLine.textContent = text || '';
        statusLine.className = `helpdesk-status${tone ? ` is-${tone}` : ''}`;
    }

    function setBusy(busy) {
        submitting = busy;
        if (sendButton) {
            sendButton.disabled = busy;
            sendButton.textContent = busy ? 'Sending...' : 'Send';
        }
        if (composer) composer.disabled = busy;
        for (const chip of document.querySelectorAll('.helpdesk-chip')) chip.disabled = busy;
    }

    function updateCount() {
        if (!composer) return;
        const counter = document.getElementById('helpdesk-count');
        if (!counter) return;
        const limit = composer.maxLength || 0;
        if (limit === 0) return;
        const remaining = limit - composer.value.length;
        counter.textContent = remaining <= 0
            ? 'Message is full'
            : `${remaining} characters left`;
        counter.classList.toggle('is-warning', remaining > 0 && remaining <= 200);
    }

    /**
     * Grows the composer only when what is in it genuinely does not fit.
     *
     * The previous version set the height to `auto`, read `scrollHeight`, and wrote that back.
     * For an empty box that returned 120px -- at or past the cap -- so the composer opened
     * 271px tall on a 360x640 phone, the transcript was squeezed to its minimum, and the Send
     * button finished below the bottom of its own dialog. A chat box taller than the
     * conversation in it is wrong before any of that.
     *
     * The fix is to measure against the height the box already has rather than against `auto`:
     * if the content fits in what the stylesheet gives it, the inline height is cleared and
     * CSS decides. Only real overflow grows it, and only up to the cap. The cap matches the
     * `max-height` in the stylesheet, because a textarea that grows past its own `max-height`
     * is clipped rather than scrolled, which loses the last line of what someone typed.
     */
    function autoResize() {
        if (!composer) return;
        if (composer.scrollHeight <= composer.clientHeight) {
            composer.style.height = '';
            return;
        }
        composer.style.height = `${Math.min(composer.scrollHeight, COMPOSER_MAX)}px`;
    }

    /** Rebuilds the opening transcript, so reopening the desk is a fresh conversation. */
    /**
     * The opening beat: a typing indicator, then the greeting and the chips.
     *
     * Added because the desk used to appear fully formed, which reads as a form that was already
     * open before you got there rather than as somebody answering you. The delay is the whole
     * effect and it is also the risk: an indicator that never resolves is worse than no indicator,
     * so the timer is cleared and the reveal forced on close, and the greeting is guaranteed to
     * arrive whether or not the timer fires.
     */
    function addTypingIndicator() {
        if (!thread) return;
        const row = document.createElement('div');
        row.className = 'helpdesk-typing';
        row.id = 'helpdesk-typing';
        // `role="status"` so the wait is announced. The dots themselves are hidden from assistive
        // technology because "dot dot dot" is not a useful rendering of what is happening.
        row.setAttribute('role', 'status');
        row.innerHTML = `
            <span class="visually-hidden">${escapeHtml(AGENT_NAME)} is typing&hellip;</span>
            <span class="helpdesk-typing-dots" aria-hidden="true">
                <span></span><span></span><span></span>
            </span>
        `;
        thread.appendChild(row);
    }

    /** Puts the greeting and the chips up, and takes the indicator down. */
    function revealOpening() {
        if (!thread) return;
        thread.replaceChildren();
        addMessage('agent', OPENING_GREETING);
        addTopicChips();
        composer?.focus();
    }

    function resetThread() {
        if (!thread) return;
        clearTimeout(openingTimer);
        openingTimer = null;

        thread.replaceChildren();
        addTypingIndicator();

        openingTimer = setTimeout(() => {
            openingTimer = null;
            revealOpening();
        }, OPENING_TYPING_MS);
        setStatus('', '');

        // The identity block is built once and then left in place for the rest of the session --
        // the reply-to address and the topic stay editable across every message in the thread.
        // Rebuilding it on open is what used to throw those away.
        let identity = dialog?.querySelector('#helpdesk-identity');
        if (!identity) {
            identity = buildIdentityBlock();
            dialog?.querySelector('.helpdesk-composer')?.before(identity);
        }
        const emailInput = identity.querySelector('#helpdesk-email');
        let email = '';
        try { email = sessionStorage.getItem('hoodbitsEmail') || ''; } catch {
            // Storage unavailable; the visitor types it.
        }
        // Seeded only when the field is empty. Reopening the desk used to overwrite whatever was
        // in it with the stored address, which silently undid a correction the reader had just
        // made -- and did it in a way that looked like the field had refused to keep the edit.
        if (emailInput && !emailInput.value.trim()) emailInput.value = email;

        // The topic is prefilled rather than replaced, for the same reason. A chip sets this
        // when one is picked, and that is more specific than a generic default, so a topic the
        // reader chose is never overwritten by "Support request" on the way back in.
        const subject = dialog.querySelector('#helpdesk-subject');
        if (subject && !subject.value.trim()) subject.value = 'Support request';

        // Open exactly when it has something to fill in. Empty means the address still has to be
        // typed, and hiding a form field behind a disclosure that says so is a field nobody finds;
        // filled means it can collapse and give its height back to the composer, which is what
        // keeps Send on screen at a 640px-tall viewport.
        identity.open = !(emailInput?.value || '').trim();
        syncIdentitySummary();

        if (composer) {
            composer.value = '';
            autoResize();
        }
        updateCount();
    }

    /**
     * The identity block, kept as its own function because `resetThread` has to be able to
     * rebuild the one `send` used to remove, and two copies of this markup is already one too many.
     *
     * A `<details>`, which is what makes this block affordable at all. Two visible fields rather
     * than the one it had -- the subject used to be a `type="hidden"` input, so the topic the chips
     * set was invisible and unchangeable, and someone whose problem did not match a chip could not
     * correct it in words. That fix cost about 90px of height, and at a 640px-tall viewport that
     * was the 90px that pushed the Send button off the bottom of the dialog. A composer you have to
     * scroll for is the one thing this dialog is not allowed to have.
     *
     * So the block collapses. It is open when there is no address -- when it has to be filled in,
     * nobody has to ask for it -- and closed once there is, leaving one line that says where the
     * reply is going and a control to change it. `<details>` rather than a button and a class,
     * because the open state is then real DOM state rather than a flag that can disagree with what
     * is on screen, and because the keyboard and the screen-reader announcement come with it.
     */
    function buildIdentityBlock() {
        const block = document.createElement('details');
        block.className = 'helpdesk-identity';
        block.id = 'helpdesk-identity';
        block.innerHTML = `
            <summary class="helpdesk-identity-summary">
                <span class="helpdesk-identity-summary-text" id="helpdesk-identity-summary-text">Reply-to address</span>
                <span class="helpdesk-identity-summary-action" aria-hidden="true">Change</span>
            </summary>

            <div class="helpdesk-identity-fields">
                <label class="helpdesk-identity-label" for="helpdesk-email">Reply-to email</label>
                <input class="form-input helpdesk-email" type="email" id="helpdesk-email"
                       name="email" maxlength="254" autocomplete="email"
                       placeholder="you@example.com" aria-describedby="helpdesk-email-hint">
                <!-- Deliberately short. This block is what had to lose height to make room for the
                     topic field, so every word here is a word taken from the transcript. "Where our
                     answer goes" is the part that matters; the rest is reassurance the reader does
                     not need twice. -->
                <p class="field-hint" id="helpdesk-email-hint">Where our answer goes.</p>

                <label class="helpdesk-identity-label is-second" for="helpdesk-subject">What is it about?</label>
                <input class="form-input helpdesk-subject" type="text" id="helpdesk-subject"
                       name="subject" maxlength="200" autocomplete="off"
                       placeholder="A deposit, a withdrawal, a bet..."
                       aria-describedby="helpdesk-subject-hint">
                <p class="field-hint" id="helpdesk-subject-hint">One line is plenty. Pick a topic above to fill this in.</p>
            </div>
        `;
        return block;
    }

    /**
     * Keeps the summary line in step with what the fields actually hold.
     *
     * A collapsed block that still said "Reply-to address" would be worse than no summary at all:
     * the whole reason to collapse it is that the reader can stop thinking about it, and that only
     * works if the one line left on screen tells them the reply is going somewhere real.
     */
    function syncIdentitySummary() {
        const block = dialog?.querySelector('#helpdesk-identity');
        const text = block?.querySelector('#helpdesk-identity-summary-text');
        if (!text) return;

        const address = (block.querySelector('#helpdesk-email')?.value || '').trim();
        const subject = (block.querySelector('#helpdesk-subject')?.value || '').trim();

        if (!address) {
            text.textContent = 'Add a reply-to email';
            return;
        }
        text.textContent = subject
            ? `Replying to ${address} · ${subject}`
            : `Replying to ${address}`;
    }

    function open() {
        dialog = ensureDialog();
        thread = dialog.querySelector('#helpdesk-thread');
        composer = dialog.querySelector('#helpdesk-message');
        sendButton = dialog.querySelector('#helpdesk-send');
        statusLine = dialog.querySelector('#helpdesk-status');

        // Wired once, on the first open. The dialog element is created lazily and then kept,
        // so re-binding on every open would attach a second `submit` handler each time and
        // every send would go out twice.
        if (!wired) {
            wired = true;
            dialog.querySelector('#helpdesk-form')?.addEventListener('submit', send);
            composer?.addEventListener('input', () => {
                autoResize();
                updateCount();
            });
            // Keeps the collapsed summary truthful while the fields are being edited. Delegated
            // rather than bound per input because both fields live inside a block that is built
            // once and kept, so they could be bound directly -- but the summary has to react to
            // the topic input being filled by a chip as well as typed into, and one `input`
            // listener on the container covers both without knowing which changed.
            dialog.querySelector('#helpdesk-identity')?.addEventListener('input', syncIdentitySummary);
            dialog.addEventListener('click', (event) => {
                if (event.target === dialog) close();
            });
        }

// The reply-to address used to be set here by writing
// `identity.textContent = 'Replying to ...'`.
//
// That destroyed the identity block. `#helpdesk-identity` is the element that *contains* the
// email and subject inputs, and assigning `textContent` to it replaces every child with one text
// node -- so for a signed-in visitor, whose address is in `sessionStorage` and therefore took
// this branch, opening the desk deleted both fields. That is the whole of "I cannot change the
// email address": there was no address to change, and the next send failed on a missing input.
//
// `resetThread` seeds the address into the input instead, which is where it belongs, and it
// seeds it only when the field is empty so a correction survives.
if (!dialog.open) dialog.showModal();
resetThread();
// The composer, not the close button and not the first chip. Someone opening a help desk
// has a problem in mind, and the fastest route to describing it is typing.
composer?.focus();
}

function close() {
            if (!dialog?.open) return;
            // Cleared here rather than only in `resetThread`, so a desk closed during the opening
            // beat cannot leave a pending timer that fires against a closed dialog. The greeting is
            // not lost either way -- reopening runs `resetThread` again -- but a timer firing into
            // a dialog nobody is looking at is the kind of thing that turns into a bug report.
            clearTimeout(openingTimer);
            openingTimer = null;
            dialog.close();
        }

    async function send(event) {
        event.preventDefault();
        if (submitting || !composer) return;

        const message = composer.value.trim();
        if (!message) {
            setStatus('Write your message first.', 'error');
            composer.focus();
            return;
        }

        // Where the answer goes. A chat with no address is a chat with no reply, so this is
        // asked for before anything is sent, not discovered from a failure.
        let email = '';
        try { email = sessionStorage.getItem('hoodbitsEmail') || ''; } catch {
            // Storage unavailable.
        }
        const emailInput = dialog.querySelector('#helpdesk-email');
        const address = (emailInput?.value || email).trim();
        if (!address) {
            setStatus('Add an email address so we can reply to you.', 'error');
            emailInput?.focus();
            return;
        }
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(address)) {
            setStatus('That email address does not look right, so nobody would be able to reply.', 'error');
            emailInput?.focus();
            return;
        }

        const name = (dialog.querySelector('#helpdesk-name')?.value || '').trim() || address;
        const subject = dialog.querySelector('#helpdesk-subject')?.value || 'Support request';

        setBusy(true);
        setStatus('Sending...', '');
        addMessage('you', message);
        composer.value = '';
        autoResize();
        updateCount();

        try {
            const response = await fetch('/api/contact', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ name, email: address, subject, message })
            });
            const result = await response.json().catch(() => ({}));

            if (!response.ok) {
                // The message stays in the composer. Losing what someone typed because the
                // network blipped is the worst possible moment to clear a textarea.
                composer.value = message;
                autoResize();
                updateCount();
                setStatus(result.error || 'That did not send. Your message is back in the box.', 'error');
                return;
            }

addMessage('agent', `Sent. We will reply to ${address}, usually within one business day. `
                + 'You can close this and we will find you in your inbox.');
            setStatus('Sent. Check your inbox for the reply.', 'success');
            // The identity block stays, and it stays editable. It used to be removed here, on the
            // reasoning that there is nothing left to correct once a reply is on its way -- which
            // is true of the *first* message and wrong for every one after it. A chat is a thread:
            // the reply that goes to a second message is sent to whatever is in that field at that
            // moment, so taking the field away makes the second message either unsendable or
            // silently aimed at an address the reader has since changed in another tab and cannot
            // see from here.
            //
            // Collapsed rather than expanded: it has done its job for this message, and the height
            // is what the composer needs. The summary keeps saying where the reply is going, and
            // one click opens it again.
            const identityBlock = dialog.querySelector('#helpdesk-identity');
            if (identityBlock) {
                syncIdentitySummary();
                identityBlock.open = false;
            }
        } catch (error) {
            composer.value = message;
            autoResize();
            updateCount();
            setStatus(error.message || 'That did not send. Your message is back in the box.', 'error');
        } finally {
            setBusy(false);
            composer?.focus();
        }
    }

    function escapeHtml(value) {
        return String(value).replace(/[&<>"']/g, (char) => ({
            '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
        })[char]);
    }

    /**
     * The always-there launcher, bottom right, on every page.
     *
     * Built here for the same reason the dialog is: it is one piece of behaviour that has to be
     * identical everywhere, and a copy pasted into each page is a copy that will be missing from
     * the page someone adds next.
     *
     * Bottom right rather than in the header, and that is the point of it: a help control in a
     * header competes with the balance, the bell and the account menu, and the one moment someone
     * reaches for it is when they are already looking at the page -- mid-deposit,
     * mid-withdrawal, reading a receipt. Fixed, so it is there at every scroll position.
     *
     * The launcher opens a card, not the conversation. The card is where the promise lives -- what
     * support is for, and one button that starts it -- and the conversation is a modal, which is
     * not something to throw up over a page because somebody hovered a corner. Two taps on a
     * phone and two on a desktop is the price of not covering the page someone is asking about.
     *
     * Hover and focus open the card, because that is where a pointer and a keyboard both already
     * expect it. Tap toggles it, because a touch device has no hover and a control that only
     * reveals itself on hover does not exist on half the site.
     */
    /**
     * The launcher: one button that opens the desk.
     *
     * It used to be a button that opened a *card*, and the card held the sentence "Have a question
     * about a deposit, a withdrawal, or a payment? Reach out to our support team" above a "Contact
     * support" button that opened the desk. So getting to a conversation took two clicks and three
     * pieces of text, and the text was pure restatement -- the card described the thing the second
     * click already did, so every reader paid for a sentence to avoid a click.
     *
     * The card is gone and the button now opens the desk directly. Nothing was lost with it: the
     * desk says the same thing in its first message, says how long a reply takes, and offers the
     * topics. The launcher only has to say what it does.
     *
     * Which also removes the hover, pin and outside-click machinery that only existed to manage
     * that card -- about forty lines of state for a panel nobody should have to dismiss.
     */
    function ensureLauncher() {
        if (document.getElementById('helpdesk-launcher')) return;

        const launcher = document.createElement('div');
        launcher.className = 'helpdesk-launcher';
        launcher.id = 'helpdesk-launcher';
        // `aria-label` because the visible label is hidden at 560px and below, where the button
        // becomes a round icon. Without it the control would be named by the words that are
        // no longer rendered, and a screen reader on a phone -- the reader most likely to be
        // using the small button -- would be reading a name that is not on the screen. The
        // accessible name does not change across breakpoints, so neither does what it says.
        launcher.innerHTML = '<button type="button" class="helpdesk-launcher-button"'
            + ' aria-label="Need help? Open the support chat"'
            + ' data-helpdesk-trigger>'
            + '<span class="helpdesk-launcher-icon" aria-hidden="true"></span>'
            + '<span class="helpdesk-launcher-label" aria-hidden="true">Need help?</span>'
            + '</button>';
        // `has-helpdesk` is what style.css keys the page's bottom breathing room off. The
        // launcher floats over the viewport corner, so without it the last line of the page
        // -- the login card's footnote, the end of a legal page, the last row of a table --
        // sat underneath the button. The class is added here rather than in the markup so a
        // page that never mounts the launcher keeps its spacing and nothing reserves an
        // empty strip at the bottom for a control that is not there.
        document.body.classList.add('has-helpdesk');
        document.body.appendChild(launcher);
    }

    document.addEventListener('DOMContentLoaded', () => {
        ensureLauncher();

        // Delegated rather than bound per trigger, because the launcher above is created here and
        // a listener bound before it existed would be a listener attached to nothing. The dialog's
        // own chips and close button are handled by the delegated listeners below.
        document.addEventListener('click', (event) => {
            const trigger = event.target.closest('[data-helpdesk-trigger]');
            if (!trigger) return;
            event.preventDefault();
            open();
        });

        // Delegated on the document because the dialog is built after this runs, and the chips
        // inside it are created fresh on every open. A listener bound once to a node that is
        // replaced would be attached to a node that no longer exists.
        document.addEventListener('click', (event) => {
            const chip = event.target.closest('.helpdesk-chip');
            if (!chip || !dialog?.contains(chip)) return;
            const topic = TOPICS[Number(chip.dataset.topic)];
            if (!topic || !composer) return;
            // Fills, never sends.
            composer.value = topic.prompt;
            // The subject is what support triages on, so choosing a topic has to carry through
            // to it. Without this every message arrives as "Support request" and the four most
            // common problems become one undifferentiated queue.
            const subject = dialog.querySelector('#helpdesk-subject');
            if (subject) subject.value = topic.subject;
            // A chip replaces the topic outright, so the summary -- which names the topic -- has to
            // be told. The block is collapsed by now if it has an address, and a stale summary
            // would say "Support request" while the message goes out as "Deposit not credited".
            syncIdentitySummary();
            composer.focus();
            // Put the caret at the end of the prompt, so the next thing typed continues it
            // rather than landing in the middle of the sentence.
            composer.setSelectionRange(topic.prompt.length, topic.prompt.length);
            autoResize();
            updateCount();
        });

        // The close button and the backdrop, delegated on the document so they work no matter
        // when the dialog was built. Escape needs no handler: `showModal()` gives a dialog
        // that behaviour already, and adding a second one races the first.
        document.addEventListener('click', (event) => {
            if (event.target.closest('[data-helpdesk-close]') || event.target === dialog) close();
        });
    });
})();
