(function () {
    'use strict';

    function sparkles() {
        return '<g fill="#fff" opacity=".7"><circle cx="18" cy="24" r="1.4"/><circle cx="94" cy="18" r="1.2"/><circle cx="106" cy="66" r="1.6"/><circle cx="16" cy="82" r="1.1"/></g>';
    }

    function artwork(slug) {
        const key = String(slug || '').toLowerCase();
        if (key === 'auto_roulette' || key === 'auto-roulette') {
            // Auto Roulette is the live table: a countdown clock beside a small wheel.
            return '<ellipse cx="60" cy="106" rx="43" ry="7" fill="#020806" opacity=".55"/>'
                + '<rect x="8" y="20" width="104" height="80" rx="16" fill="#0d3b28" stroke="#34d399" stroke-width="2.5"/>'
                + '<circle cx="40" cy="60" r="25" fill="#07130e" stroke="#f5cf72" stroke-width="4"/>'
                + '<g stroke="#94a3b8" stroke-width="2"><path d="M40 40v3M40 77v3M20 60h3M57 60h3"/></g>'
                + '<path d="M40 60V46M40 60l11 7" stroke="#e2e8f0" stroke-width="3.5" stroke-linecap="round"/>'
                + '<circle cx="40" cy="60" r="3.5" fill="#34d399"/>'
                + '<g transform="translate(82 61)">'
                + '<circle r="20" fill="#1f2937" stroke="#fbbf24" stroke-width="3"/>'
                + '<path d="M0 0 0-19a19 19 0 0 1 16 9z" fill="#dc2626"/>'
                + '<path d="M0 0l16-10a19 19 0 0 1 2 14z" fill="#0f172a"/>'
                + '<path d="M0 0l-18-1a19 19 0 0 1 8-16z" fill="#dc2626"/>'
                + '<path d="M0 0l-10 16a19 19 0 0 1-8-17z" fill="#0f172a"/>'
                + '<circle r="5" fill="#fbbf24"/></g>'
                + '<circle cx="82" cy="25" r="4" fill="#fbbf24"/>';
        }
        if (key === 'roulette') {
            return '<ellipse cx="60" cy="104" rx="43" ry="8" fill="#020806" opacity=".55"/><g transform="rotate(-10 60 58)"><circle cx="60" cy="58" r="43" fill="#3d1e12" stroke="#d6a45b" stroke-width="4"/><circle cx="60" cy="58" r="34" fill="#07130e" stroke="#f5cf72" stroke-width="2"/><path d="M60 58V24a34 34 0 0 1 24 10z" fill="#0e7a4c"/><path d="M60 58l24-24a34 34 0 0 1 10 24z" fill="#b91c35"/><path d="M60 58h34a34 34 0 0 1-10 24z" fill="#20252b"/><path d="M60 58l24 24a34 34 0 0 1-24 10z" fill="#b91c35"/><circle cx="60" cy="58" r="13" fill="#5b3521" stroke="#dcae61" stroke-width="3"/><circle cx="60" cy="58" r="5" fill="#e8edf0"/></g><g transform="translate(75 80)"><ellipse cx="0" cy="16" rx="23" ry="7" fill="#020806" opacity=".45"/><circle cx="-12" cy="8" r="13" fill="#111827" stroke="#e5e7eb" stroke-width="2"/><circle cx="8" cy="15" r="13" fill="#b91c35" stroke="#fecaca" stroke-width="2"/><circle cx="20" cy="5" r="13" fill="#198754" stroke="#86efac" stroke-width="2"/></g>';
        }
        if (key === 'sic_bo' || key === 'sic-bo') {
            // Three dice, not one: Sic Bo reads at a glance next to plain Dice.
            return '<ellipse cx="60" cy="106" rx="44" ry="8" fill="#07030d" opacity=".5"/>'
                + '<g transform="rotate(-14 38 54)"><rect x="13" y="29" width="48" height="48" rx="12" fill="#f8fafc" stroke="#c4b5fd" stroke-width="2.5"/><g fill="#4c1d95"><circle cx="25" cy="41" r="4.5"/><circle cx="49" cy="65" r="4.5"/></g></g>'
                + '<g transform="rotate(10 69 46)"><rect x="45" y="21" width="46" height="46" rx="11" fill="#ede9fe" stroke="#ddd6fe" stroke-width="2.5"/><g fill="#4c1d95"><circle cx="56" cy="32" r="4.2"/><circle cx="80" cy="32" r="4.2"/><circle cx="68" cy="44" r="4.2"/><circle cx="56" cy="56" r="4.2"/><circle cx="80" cy="56" r="4.2"/></g></g>'
                + '<g transform="rotate(-6 85 84)"><rect x="65" y="65" width="40" height="40" rx="10" fill="#ddd6fe" stroke="#c4b5fd" stroke-width="2.5"/><g fill="#4c1d95"><circle cx="75" cy="75" r="3.8"/><circle cx="85" cy="85" r="3.8"/><circle cx="95" cy="95" r="3.8"/></g></g>';
        }
        if (key === 'dice') {
            return '<ellipse cx="61" cy="105" rx="44" ry="8" fill="#07030d" opacity=".5"/><g transform="rotate(-12 46 54)"><rect x="19" y="24" width="54" height="54" rx="12" fill="#c5b5ef" stroke="#eee9ff" stroke-width="2"/><path d="M31 24h30l12 11H31z" fill="#fff" opacity=".38"/><g fill="#3d235f"><circle cx="33" cy="38" r="5"/><circle cx="59" cy="64" r="5"/><circle cx="46" cy="51" r="5"/></g></g><g transform="rotate(13 82 82)"><rect x="58" y="57" width="48" height="48" rx="11" fill="#57349a" stroke="#bba1e8" stroke-width="2"/><g fill="#2a1648"><circle cx="70" cy="69" r="4"/><circle cx="82" cy="69" r="4"/><circle cx="94" cy="69" r="4"/><circle cx="70" cy="93" r="4"/><circle cx="94" cy="93" r="4"/></g></g>';
        }
        if (key === 'coinflip') {
            return '<ellipse cx="60" cy="106" rx="40" ry="7" fill="#02091a" opacity=".5"/><path d="M24 55a38 38 0 0 1 61-20" fill="none" stroke="#78c9ff" stroke-width="5" stroke-linecap="round"/><path d="M96 65a38 38 0 0 1-61 20" fill="none" stroke="#2e75c9" stroke-width="4" stroke-linecap="round"/><g transform="rotate(-8 60 58)"><ellipse cx="63" cy="60" rx="36" ry="43" fill="#7a5012"/><circle cx="57" cy="57" r="38" fill="#ffc83d" stroke="#ffe79a" stroke-width="4"/><circle cx="57" cy="57" r="29" fill="none" stroke="#9c6417" stroke-width="2"/><text x="57" y="77" text-anchor="middle" fill="#8e5a12" font-size="48" font-weight="900" font-family="sans-serif">$</text></g>';
        }
        if (key === 'limbo') {
            // Limbo is a target-threshold game: a vertical voltage gauge, a bright target
            // rail and a struck bullseye. It deliberately shares no silhouette with Crash.
            return '<defs><linearGradient id="limbo-beam" x1="0" y1="1" x2="0" y2="0"><stop offset="0" stop-color="#7c3aed" stop-opacity=".1"/><stop offset="1" stop-color="#c4b5fd"/></linearGradient></defs>'
                + '<ellipse cx="62" cy="108" rx="38" ry="7" fill="#05010d" opacity=".55"/>'
                + '<rect x="54" y="18" width="16" height="90" rx="8" fill="#170f33" stroke="#5b21b6" stroke-width="2"/>'
                + '<rect x="57" y="44" width="10" height="61" rx="5" fill="url(#limbo-beam)"/>'
                + '<g stroke="#a78bfa" stroke-width="2"><path d="M42 92h42M46 74h34M50 56h26M54 38h18"/></g>'
                + '<path d="M62 27 51 55h10l-6 23 20-31H64l9-20z" fill="#fde047" stroke="#f59e0b" stroke-width="1.5"/>'
                + '<circle cx="62" cy="66" r="19" fill="#0b0718" stroke="#8b5cf6" stroke-width="3"/>'
                + '<circle cx="62" cy="66" r="12" fill="none" stroke="#f0abfc" stroke-width="2" opacity=".7"/>'
                + '<circle cx="62" cy="66" r="4" fill="#f0abfc"/>'
                + '<text x="96" y="27" text-anchor="middle" fill="#e9d5ff" font-size="13" font-weight="900" font-family="sans-serif">2.4×</text>';
        }
        if (key === 'crash') {
            // Crash is a rocket and an exponential curve with a thrust trail. Distinct colors,
            // distinct shape, and no gauge/target language from Limbo.
            return '<defs><linearGradient id="crash-line" x1="0" y1="1" x2="1" y2="0"><stop offset="0" stop-color="#0ea5e9"/><stop offset="1" stop-color="#5eead4"/></linearGradient></defs>'
                + '<path d="M17 102V19M17 102h92" stroke="#334155" stroke-width="2.5" stroke-linecap="round"/>'
                + '<path d="M18 98C43 96 55 82 70 60 82 42 94 29 106 21L106 102H18Z" fill="#0ea5e9" opacity=".16"/>'
                + '<path d="M18 98C43 96 55 82 70 60 82 42 94 29 106 21" fill="none" stroke="url(#crash-line)" stroke-width="5" stroke-linecap="round"/>'
                + '<g transform="translate(94 18) rotate(43)">'
                + '<path d="M0-19c9 8 10 20 0 31-10-11-9-23 0-31z" fill="#f8fafc" stroke="#bae6fd" stroke-width="1.5"/>'
                + '<circle cx="0" cy="-4" r="4" fill="#0ea5e9" stroke="#082f49" stroke-width="1.5"/>'
                + '<path d="M-7 9-15 18l10-1M7 9l8 9-10-1" fill="#f43f5e"/>'
                + '<path d="M0 14c3 7 2 12 0 17-2-5-3-10 0-17z" fill="#fb923c"/></g>'
                + '<g fill="#5eead4" opacity=".85"><circle cx="37" cy="82" r="2.5"/><circle cx="51" cy="71" r="2"/><circle cx="63" cy="54" r="1.7"/></g>';
        }
        if (key === 'plinko') {
            return '<g fill="#8aa0ad" stroke="#d7e2e8" stroke-width=".5"><circle cx="60" cy="23" r="4"/><circle cx="48" cy="39" r="4"/><circle cx="72" cy="39" r="4"/><circle cx="36" cy="55" r="4"/><circle cx="60" cy="55" r="4"/><circle cx="84" cy="55" r="4"/><circle cx="24" cy="71" r="4"/><circle cx="48" cy="71" r="4"/><circle cx="72" cy="71" r="4"/><circle cx="96" cy="71" r="4"/></g><circle cx="60" cy="16" r="7" fill="#fde047" stroke="#fff7c2" stroke-width="2"/><path d="M60 16l-12 23 12 16-12 16" fill="none" stroke="#facc15" stroke-width="3" stroke-linecap="round" opacity=".7"/><rect x="12" y="88" width="18" height="22" rx="5" fill="#dc2626"/><rect x="32" y="88" width="18" height="22" rx="5" fill="#ea580c"/><rect x="52" y="88" width="18" height="22" rx="5" fill="#facc15"/><rect x="72" y="88" width="18" height="22" rx="5" fill="#22c55e"/><rect x="92" y="88" width="18" height="22" rx="5" fill="#16a34a"/>';
        }
        if (key === 'wheel') {
            return '<ellipse cx="60" cy="106" rx="41" ry="7" fill="#030b02" opacity=".5"/><circle cx="60" cy="57" r="43" fill="#10240a" stroke="#f4cf62" stroke-width="5"/><path d="M60 57V14a43 43 0 0 1 30 13z" fill="#ef4444"/><path d="M60 57l30-30a43 43 0 0 1 13 30z" fill="#22c55e"/><path d="M60 57h43a43 43 0 0 1-13 30z" fill="#3b82f6"/><path d="M60 57l30 30a43 43 0 0 1-30 13z" fill="#a855f7"/><path d="M60 57v43a43 43 0 0 1-30-13z" fill="#f59e0b"/><circle cx="60" cy="57" r="12" fill="#f8fafc" stroke="#10240a" stroke-width="4"/><circle cx="60" cy="57" r="4" fill="#16a34a"/><path d="M60 5l-9 15h18z" fill="#fff3af" stroke="#d4a72c" stroke-width="2"/><g fill="#16a34a"><rect x="18" y="96" width="23" height="15" rx="5"/><rect x="48" y="96" width="23" height="15" rx="5" fill="#2563eb"/><rect x="78" y="96" width="23" height="15" rx="5" fill="#dc2626"/></g>';
        }
        if (key === 'slots') {
            return '<ellipse cx="60" cy="107" rx="43" ry="7" fill="#10030f" opacity=".55"/><rect x="16" y="31" width="88" height="64" rx="16" fill="#f59e0b" stroke="#ffd978" stroke-width="3"/><rect x="24" y="39" width="72" height="44" rx="8" fill="#26091f" stroke="#6e254c" stroke-width="2"/><rect x="29" y="44" width="19" height="34" rx="5" fill="#fffaf0"/><rect x="51" y="44" width="19" height="34" rx="5" fill="#fffaf0"/><rect x="73" y="44" width="18" height="34" rx="5" fill="#fffaf0"/><g fill="#dc2626" font-family="sans-serif" font-size="25" font-weight="900" text-anchor="middle"><text x="38.5" y="70">7</text><text x="60.5" y="70">7</text><text x="82" y="70">7</text></g>';
        }
        if (key === 'blackjack') {
            return '<ellipse cx="61" cy="108" rx="43" ry="7" fill="#020806" opacity=".55"/><g transform="rotate(-13 39 65)"><rect x="12" y="27" width="52" height="72" rx="9" fill="#f8fafc" stroke="#cbd5e1" stroke-width="2"/><text x="22" y="46" fill="#0f172a" font-size="16" font-weight="900" font-family="sans-serif">A</text><path d="M38 57c-11-13-22 5 0 20 22-15 11-33 0-20z" fill="#0f172a"/><text x="22" y="92" fill="#0f172a" font-size="13" font-weight="900" font-family="sans-serif">A</text></g><g transform="rotate(9 79 63)"><rect x="57" y="23" width="52" height="72" rx="9" fill="#f8fafc" stroke="#cbd5e1" stroke-width="2"/><text x="67" y="42" fill="#b91c1c" font-size="16" font-weight="900" font-family="sans-serif">K</text><path d="M83 58c-12-14-23 5 0 21 23-16 12-35 0-21z" fill="#b91c1c"/><text x="67" y="88" fill="#b91c1c" font-size="13" font-weight="900" font-family="sans-serif">K</text></g><circle cx="92" cy="26" r="16" fill="#16a34a" stroke="#86efac" stroke-width="2"/><text x="92" y="31" text-anchor="middle" fill="#04130d" font-size="12" font-weight="900" font-family="sans-serif">21</text><g><circle cx="25" cy="103" r="11" fill="#dc2626" stroke="#fca5a5" stroke-width="2"/><circle cx="48" cy="105" r="11" fill="#0f172a" stroke="#94a3b8" stroke-width="2"/><circle cx="71" cy="103" r="11" fill="#16a34a" stroke="#86efac" stroke-width="2"/></g>';
        }
        if (key === 'baccarat') {
            return '<ellipse cx="61" cy="106" rx="42" ry="7" fill="#020607" opacity=".55"/><g transform="rotate(-10 43 64)"><rect x="14" y="28" width="52" height="70" rx="9" fill="#fbfdff" stroke="#a8d5cf" stroke-width="2"/><text x="25" y="47" fill="#dc2626" font-size="16" font-weight="900" font-family="sans-serif">A</text><path d="M40 58c-11-13-22 5 0 19 22-14 11-32 0-19z" fill="#dc2626"/></g><g transform="rotate(9 78 62)"><rect x="55" y="24" width="52" height="70" rx="9" fill="#f9fafb" stroke="#d3dce0" stroke-width="2"/><text x="66" y="43" fill="#111827" font-size="16" font-weight="900" font-family="sans-serif">K</text><path d="M81 61c-12-14-23 5 0 20 23-15 12-34 0-20z" fill="#111827"/></g><circle cx="64" cy="98" r="15" fill="#b91c1c" stroke="#fbbf24" stroke-width="3"/>';
        }
        if (key === 'rps') {
            return '<ellipse cx="60" cy="108" rx="43" ry="7" fill="#061012" opacity=".5"/><g transform="rotate(-12 35 70)"><rect x="12" y="48" width="44" height="44" rx="14" fill="#dbeafe" stroke="#93c5fd" stroke-width="3"/><text x="34" y="79" text-anchor="middle" font-size="34" font-family="sans-serif">✊</text></g><g transform="translate(72 38) rotate(10)"><rect x="-20" y="-20" width="44" height="44" rx="14" fill="#fef3c7" stroke="#fde68a" stroke-width="3"/><text x="2" y="11" text-anchor="middle" font-size="34" font-family="sans-serif">✌</text></g>';
        }
        if (key === 'dragon_tiger') {
            return '<g transform="rotate(-10 43 64)"><rect x="14" y="28" width="52" height="70" rx="9" fill="#7f1d1d" stroke="#f87171" stroke-width="3"/><text x="40" y="73" text-anchor="middle" fill="#fff" font-size="34" font-family="sans-serif">🐉</text></g><g transform="rotate(10 78 62)"><rect x="55" y="24" width="52" height="70" rx="9" fill="#b45309" stroke="#fbbf24" stroke-width="3"/><text x="81" y="69" text-anchor="middle" fill="#fff" font-size="34" font-family="sans-serif">🐅</text></g>';
        }
        if (key === 'keno') {
            return '<rect x="12" y="20" width="96" height="82" rx="13" fill="#102c44" stroke="#7dd3fc" stroke-width="2"/><g fill="#334155"><rect x="21" y="29" width="18" height="18" rx="6"/><rect x="51" y="29" width="18" height="18" rx="6"/><rect x="81" y="29" width="18" height="18" rx="6"/><rect x="21" y="53" width="18" height="18" rx="6"/><rect x="51" y="53" width="18" height="18" rx="6" fill="#10b981"/><rect x="81" y="53" width="18" height="18" rx="6"/><rect x="21" y="77" width="18" height="18" rx="6"/><rect x="51" y="77" width="18" height="18" rx="6"/><rect x="81" y="77" width="18" height="18" rx="6"/></g><g fill="#fff" font-size="9" font-weight="900" text-anchor="middle" font-family="sans-serif"><text x="30" y="41">7</text><text x="60" y="41">12</text><text x="90" y="41">23</text><text x="60" y="65">45</text><text x="30" y="89">68</text><text x="90" y="89">80</text></g>';
        }
        if (key === 'cross-road' || key === 'cross_road') {
            return '<rect x="6" y="12" width="108" height="96" rx="14" fill="#0b1220" stroke="#334155" stroke-width="2"/>'
                + '<rect x="6" y="12" width="108" height="96" rx="14" fill="#fbbf24" opacity=".13"/>'
                + '<path d="M26 108 40 30h40l14 78z" fill="#1f2937" stroke="#475569" stroke-width="2"/>'
                + '<path d="M60 104V34" stroke="#fcd34d" stroke-width="3" stroke-dasharray="7 8"/>'
                + '<g stroke="#e2e8f0" stroke-width="1.4" opacity=".45"><path d="M34 58h12M74 58h12M30 78h14M76 78h14"/></g>'
                + '<g transform="translate(28 84)"><ellipse cx="0" cy="16" rx="12" ry="3.5" fill="#000" opacity=".45"/><path d="M-8 4c0-7 4-12 8-12s8 5 8 12v10H-8z" fill="#f8fafc" stroke="#cbd5e1" stroke-width="1.5"/><circle cx="0" cy="-8" r="6.5" fill="#fef3c7" stroke="#f59e0b" stroke-width="1.5"/><path d="M-1-15l3-6 3 6z" fill="#ef4444"/><path d="M5-10l6 2-5 3z" fill="#f97316"/><circle cx="2" cy="-9" r="1.2" fill="#111"/></g>'
                + '<g transform="translate(78 46)"><rect x="-15" y="-9" width="30" height="20" rx="6" fill="#dc2626" stroke="#fca5a5" stroke-width="1.5"/><rect x="-8" y="-4" width="16" height="7" rx="2" fill="#7f1d1d"/><circle cx="-9" cy="11" r="3" fill="#111827" stroke="#64748b" stroke-width="1.5"/><circle cx="9" cy="11" r="3" fill="#111827" stroke="#64748b" stroke-width="1.5"/><path d="M-15 0h-4" stroke="#fde047" stroke-width="2"/></g>';
        }
        if (key === 'outlaw-hoodies' || key === 'outlaw_hoodies' || key === 'slots-outlaw' || key === 'slots_outlaw') {
            return '<ellipse cx="60" cy="106" rx="38" ry="7" fill="#020806" opacity=".5"/>'
                + '<path d="M60 16c-22 6-32 26-31 48 1 18 8 30 13 38h36c5-8 12-20 13-38 1-22-9-42-31-48z" fill="#15803d" stroke="#6ee7b7" stroke-width="2"/>'
                + '<path d="M38 52c6-14 16-22 22-22s16 8 22 22c-6 8-14 12-22 12s-16-4-22-12z" fill="#04130d"/>'
                + '<circle cx="52" cy="50" r="2.4" fill="#fde68a"/><circle cx="68" cy="50" r="2.4" fill="#fde68a"/>'
                + '<path d="M54 60c4 3 8 3 12 0" fill="none" stroke="#6ee7b7" stroke-width="2" stroke-linecap="round"/>'
                + '<path d="M44 72l-10 18M76 72l10 18" stroke="#fbbf24" stroke-width="3" stroke-linecap="round"/>'
                + '<circle cx="88" cy="34" r="12" fill="#fbbf24" stroke="#fff3b0" stroke-width="2"/><text x="88" y="39" text-anchor="middle" font-size="13" font-weight="900" fill="#78350f" font-family="sans-serif">$</text>';
        }
        if (key === 'candyhood' || key === 'slots-candy' || key === 'slots_candy') {
            return '<ellipse cx="60" cy="106" rx="38" ry="7" fill="#2a0618" opacity=".5"/>'
                + '<circle cx="60" cy="56" r="36" fill="#ec4899" stroke="#fbcfe8" stroke-width="2"/>'
                + '<path d="M34 40c4-14 13-22 26-22s22 8 26 22c-6-4-15-6-26-6s-20 2-26 6z" fill="#fdf2f8" opacity=".8"/>'
                + '<circle cx="48" cy="52" r="4" fill="#4a044e"/><circle cx="72" cy="52" r="4" fill="#4a044e"/>'
                + '<path d="M50 66c6 7 14 7 20 0" fill="none" stroke="#4a044e" stroke-width="3" stroke-linecap="round"/>'
                + '<g><rect x="22" y="76" width="6" height="22" rx="3" fill="#fef3c7"/><circle cx="25" cy="74" r="9" fill="#f9a8d4" stroke="#fff" stroke-width="2"/><path d="M25 65v18M16 74h18" stroke="#fff" stroke-width="2"/></g>'
                + '<g><rect x="92" y="76" width="6" height="22" rx="3" fill="#fef3c7"/><circle cx="95" cy="74" r="9" fill="#a78bfa" stroke="#fff" stroke-width="2"/><path d="M95 65v18M86 74h18" stroke="#fff" stroke-width="2"/></g>';
        }
        return '<ellipse cx="60" cy="105" rx="39" ry="7" fill="#02070a" opacity=".55"/><path d="M60 16l32 21 8 38-40 24-40-24 8-38z" fill="#62aaff" stroke="#a5e4ff" stroke-width="2"/><path d="M60 16l-32 21 32 18 32-18z" fill="#dff8ff" opacity=".7"/>';
    }

    window.GameCardArtwork = function (slug, name) {
        const key = String(slug || '').toLowerCase().replace(/[^a-z0-9]+/g, '-');
        const uid = `gc-${key || 'game'}-${key.length}`;
        return `<div class="casino-tile-artwork" aria-hidden="true"><svg viewBox="0 0 120 120" preserveAspectRatio="xMidYMid meet" role="img" aria-label="${name || slug}"><defs><radialGradient id="${uid}-glow" cx=".5" cy=".45" r=".62"><stop stop-color="#fff" stop-opacity=".24"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></radialGradient><linearGradient id="${uid}-shade" x1="0" y1="0" x2="1" y2="1"><stop stop-color="#fff" stop-opacity=".12"/><stop offset=".55" stop-color="#fff" stop-opacity="0"/><stop offset="1" stop-color="#000" stop-opacity=".18"/></linearGradient><filter id="${uid}-shadow" x="-30%" y="-30%" width="160%" height="180%"><feDropShadow dx="0" dy="7" stdDeviation="5" flood-color="#000" flood-opacity=".52"/></filter></defs><rect width="120" height="120" fill="transparent"/>${sparkles()}<circle cx="60" cy="58" r="54" fill="url(#${uid}-glow)"/><g filter="url(#${uid}-shadow)">${artwork(slug)}</g><rect width="120" height="120" fill="url(#${uid}-shade)" pointer-events="none"/></svg></div>`;
    };
})();
