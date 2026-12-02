/**
 * A short spoken-word-free tone when money moves.
 *
 * Synthesised, not a file.
 *
 * The alternative was three small audio files in the assets directory, which means three binaries
 * to keep in the repository, three sizes to argue about, three requests that only happen the first
 * time somebody is signed in -- and a folder restructure to survive later. Two oscillators and a
 * gain envelope produce the same sound in about a kilobyte of source and in no files at all.
 *
 * What it is for is narrow and specific. A credit that lands while the reader is looking at
 * another tab is invisible: no toast has fired yet, the header figure is the one they last saw,
 * and the only signal is a number that changed without being asked. A tone closes that gap, and it
 * is the only gap that needs one -- a reader looking at the page can see the toast.
 *
 * Off unless asked for. The case for it is above and it is a real one; the case against it is
 * that a sound nobody turned on is a sound that gets muted the first time it fires, permanently,
 * and the reader never learns it was there. So it is a preference in Wallet settings rather than a
 * default.
 *
 * Its own file rather than appended to `app.js`, because `app.js` is loaded on every page for the
 * header alone and this is used by four. It is loaded after `app.js`, which owns the notification
 * recorder that calls into it, and before the first notification can arrive.
 *
 * So the tones are distinct by direction rather than by severity. Money arriving and money leaving
 * are the two cases a reader must be able to tell apart with their eyes on another window, and
 * they are a rising pair and a falling pair for exactly that reason. Anything more elaborate would
 * be a sound that means nothing.
 */

/** The settings key, alongside the other client-side wallet preferences. */
const SOUND_PREFERENCE_KEY = 'offerNetworkSounds';

/**
 * The tone for each event, as two frequencies to step between.
 *
 * `C5`-ish upward for a credit, `G4`-ish downward for a debit: a rising interval reads as arrival
 * and a falling one as departure, which is the distinction the listener needs. The third is a
 * single flat note for a failure, because "it did not work" is not a direction.
 *
 * Kept as plain numbers rather than note names, so the table can be read without a reference to
 * what `587` is.
 */
const SOUND_SHAPES = {
    credit:   [523.25, 783.99],   // C5 -> G5: money arriving
    debit:    [587.33, 392.00],   // D5 -> G4: money leaving
    pending:  [440.00],           // A4: acknowledged, not settled
    failed:   [329.63, 246.94]    // E4 -> B3: did not happen
};

/**
 * The event a notification is announcing.
 *
 * Derived from the category rather than passed alongside it, because the category is already
 * carried on every notification and a second field saying roughly the same thing is a field that
 * can disagree with the first. `reward` and `deposit` are both credits; `withdrawal` and `refund`
 * are both departures, because money going back is money moving rather than money arriving.
 */
function soundShapeFor(category, tone) {
    if (tone === 'error') return SOUND_SHAPES.failed;
    switch (category) {
        case 'deposit':
        case 'reward':
        // Money arriving from someone else, rather than from this account's own activity. The
        // credit shape, so a tip sounds like the thing it is: a balance going up.
        case 'tip_received':
            return SOUND_SHAPES.credit;
        case 'referral':
            // A single note rather than the two-note credit. Nobody lost money and the account did
            // not move -- the event is "someone joined", which asks the reader to look rather than
            // telling them their balance changed.
            return SOUND_SHAPES.pending;
        case 'tip':
        case 'withdrawal':
        case 'refund':
            return SOUND_SHAPES.debit;
        default:
            // Nothing for an unrecognised category. Silence is better than a tone that means
            // something else -- a reader who learns "two notes" means a credit would be misled
            // by an event this table has never heard of.
            return null;
    }
}

/** Off by default. Not because sound is unwelcome -- see above -- but because it is unexpected. */
const SOUND_DEFAULT_ON = false;

let soundEnabled = SOUND_DEFAULT_ON;
let audioContext = null;

/** The stored preference, validated against the two real answers. */
function readSoundPreference() {
    try {
        const stored = localStorage.getItem(SOUND_PREFERENCE_KEY);
        if (stored === 'on') return true;
        if (stored === 'off') return false;
    } catch {
        // Storage unavailable: the default is the answer.
    }
    return SOUND_DEFAULT_ON;
}

function writeSoundPreference(on) {
    try {
        localStorage.setItem(SOUND_PREFERENCE_KEY, on ? 'on' : 'off');
    } catch {
        // The choice still applies to this page view.
    }
}

/**
 * The audio context, created on the first sound rather than on load.
 *
 * Every browser starts one `AudioContext` suspended and refuses to start it without a user
 * gesture, and constructing it eagerly means either a console warning on every page or a
 * suspended context that has to be resumed from somewhere. Creating it here, inside the call
 * that needs it, keeps that decision at the one moment where a gesture has just happened --
 * pressing "Save" on the settings dialog -- rather than at load, where nothing has.
 */
function getAudioContext() {
    const Ctor = window.AudioContext || window.webkitAudioContext;
    if (!Ctor) return null;
    if (!audioContext) {
        try {
            audioContext = new Ctor();
        } catch {
            return null;
        }
    }
    // A context that was suspended -- because the tab was backgrounded, or because it was created
    // during the one gesture it was allowed to start in and the browser decided otherwise --
    // resumes here. `resume()` is a promise, and the tone is scheduled immediately after it, so
    // it plays against the resumed clock rather than a suspended one that never advances.
    if (audioContext.state === 'suspended') {
        audioContext.resume().catch(() => {});
    }
    return audioContext;
}

/**
 * Plays one shape: two notes in sequence, each a short sine with a quick decay.
 *
 * Sine rather than square or sawtooth. A square wave at these frequencies is a buzzer, and the
 * point of the sound is a quiet confirmation rather than an alarm -- it plays over whatever the
 * reader is doing in another tab, so anything that grabs attention the wrong way gets muted the
 * first time and never heard again.
 *
 * The envelope is what makes it a chime rather than a beep: a 12ms attack so there is no click on
 * the attack, a 180ms decay to nothing. Two notes are 90ms apart, which is short enough to read as
 * one gesture and long enough to hear the interval between them -- and the interval is the part
 * carrying the meaning.
 */
function playSoundShape(shape) {
    const ctx = getAudioContext();
    if (!ctx || !shape || !shape.length) return;

    const now = ctx.currentTime;
    const noteLength = 0.18;
    const gap = 0.09;
    const peak = 0.07;

    shape.forEach((frequency, index) => {
        const at = now + index * gap;
        const oscillator = ctx.createOscillator();
        const gain = ctx.createGain();

        oscillator.type = 'sine';
        oscillator.frequency.setValueAtTime(frequency, at);

        gain.gain.setValueAtTime(0.0001, at);
        gain.gain.exponentialRampToValueAtTime(peak, at + 0.012);
        gain.gain.exponentialRampToValueAtTime(0.0001, at + noteLength);

        oscillator.connect(gain);
        gain.connect(ctx.destination);
        oscillator.start(at);
        oscillator.stop(at + noteLength + 0.02);
    });
}

/**
 * The sound for a notification, if there should be one.
 *
 * Called from the one place a notification is recorded, rather than from each caller. Three of the
 * callers are the ledger sweep and the fourth is a live socket message; a sound added at the
 * caller is a sound that has to be remembered in four places, and the one that gets forgotten is
 * the one nobody notices until a reader says deposits stopped making a noise.
 *
 * Nothing plays when the reader has not asked for sound, and nothing plays for an event the table
 * has no shape for.
 */
function playNotificationSound({ category = null, tone = 'info' } = {}) {
    if (!soundEnabled) return;
    const shape = soundShapeFor(category, tone);
    if (!shape) return;
    try {
        playSoundShape(shape);
    } catch {
        // A sound that fails must never take the notification down with it. The record is the
        // point; the tone is a courtesy on top of it.
    }
}

/** Applies the stored preference and keeps the checkbox in step with it. */
function initNotificationSounds() {
    soundEnabled = readSoundPreference();
    const toggle = document.getElementById('wallet-sounds');
    if (toggle) {
        toggle.checked = soundEnabled;
        toggle.addEventListener('change', () => {
            soundEnabled = toggle.checked;
            writeSoundPreference(soundEnabled);
            const status = document.getElementById('wallet-settings-status');
            if (status) {
                status.textContent = soundEnabled
                    ? 'Sounds on.'
                    : 'Sounds off.';
            }
            // Played on enable, so the reader finds out now rather than the next time money moves
            // -- which on a quiet account might be next week. A preference that cannot be checked
            // until it has been exercised is a preference that stays off.
            if (soundEnabled) playNotificationSound({ category: 'deposit', tone: 'success' });
        });
    }
}

// Exposed for pp.js, which records every notification from one place and calls this
// from it. A sound wired at each caller is a sound that has to be remembered in four places,
// and the one that gets forgotten is the one nobody notices until a reader says deposits
// stopped making a noise.
window.playNotificationSound = playNotificationSound;
