const el = { lyrics: document.querySelector('#lyrics'), track: document.querySelector('#track'), tempo: document.querySelector('#tempo'), source: document.querySelector('#source'), status: document.querySelector('#status'), settings: document.querySelector('#settings'), toggle: document.querySelector('#settings-toggle') };
let state, lyricCache = new Map(), currentKey = '', displayedKey = '', activeIndex = -1, displayedLines = [], firstPlacement = true;
function parseLrc(raw) { return (raw || '').split(/\r?\n/).flatMap(line => { const text = line.replace(/(?:\[\d{1,2}:\d{2}(?:\.\d{1,3})?\])+/g, '').trim(); return [...line.matchAll(/\[(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?\]/g)].map(m => ({ at: (+m[1] * 60 + +m[2]) * 1000 + +(m[3] || 0).padEnd(3, '0'), text })); }).filter(x => x.text).sort((a,b) => a.at-b.at); }
let syncOffsetMs = 0;
function position(track) { return track.positionMs + (track.playing ? (Date.now() - state.updatedAt) * (track.tempo || 1) : 0) - syncOffsetMs; }
async function ensureLyrics(track) { if (!track?.artist || !track?.title) return []; const key = `${track.artist}\u0000${track.title}`; if (!lyricCache.has(key)) { lyricCache.set(key, (async () => { try { const r = await fetch(`/api/lyrics?artist=${encodeURIComponent(track.artist)}&title=${encodeURIComponent(track.title)}`); const data = await r.json(); return data.error ? [] : parseLrc(data.syncedLyrics); } catch { return []; } })()); } return lyricCache.get(key); }
function centerLine() { const roll = el.lyrics.querySelector('.lyric-roll'), line = roll?.children[activeIndex]; if (!line) return; const y = el.lyrics.clientHeight / 2 - line.offsetTop - line.offsetHeight / 2; if (firstPlacement) { roll.style.transition = 'none'; roll.style.transform = `translate3d(0, ${y}px, 0)`; void roll.offsetHeight; roll.style.removeProperty('transition'); firstPlacement = false; } else { roll.style.transform = `translate3d(0, ${y}px, 0)`; } }
function displayLines(lines, key) { displayedKey = key; displayedLines = lines; activeIndex = -1; firstPlacement = true; el.lyrics.replaceChildren(); if (!lines.length) { const notice = document.createElement('p'); notice.className = 'notice'; notice.textContent = 'No time-synced lyrics are available for this track.'; el.lyrics.append(notice); return; } const roll = document.createElement('div'); roll.className = 'lyric-roll'; for (const line of lines) { const row = document.createElement('p'); row.className = 'line distant'; row.textContent = line.text; roll.append(row); } el.lyrics.append(roll); }
async function render() { const track = state?.decks?.[state?.activeDeck]; if (!track) return; const key = `${track.artist}\u0000${track.title}`; if (key !== currentKey) { currentKey = key; el.track.textContent = `${track.artist} — ${track.title}`; el.source.textContent = 'Finding lyrics…'; } el.tempo.textContent = `${Math.round((track.tempo || 1) * 100)}% tempo`;
 const lines = await ensureLyrics(track); if (key !== currentKey) return; el.source.textContent = lines.length ? 'Lyrics by LRCLIB' : 'No synced lyrics'; if (displayedKey !== key) displayLines(lines, key); if (!lines.length) return;
 let index = lines.findLastIndex(line => line.at <= position(track)); if (index < 0) index = 0; const roll = el.lyrics.querySelector('.lyric-roll'); if (document.body.dataset.density === 'word') renderWords(lines, index, position(track)); if (index === activeIndex) return; const old = activeIndex; activeIndex = index; for (const i of new Set([old - 1, old, old + 1, index - 1, index, index + 1])) { const row = roll.children[i]; if (row) row.className = `line ${i === index ? 'current' : i === index - 1 ? 'previous' : i === index + 1 ? 'next' : 'distant'}`; } requestAnimationFrame(() => { centerLine(); if (old >= 0 && document.body.dataset.motion === 'fade' && !matchMedia('(prefers-reduced-motion: reduce)').matches) { roll.getAnimations().forEach(animation => animation.cancel()); roll.animate([{ opacity: .2 }, { opacity: 1 }], { duration: 550, easing: 'ease-out' }); } });
}
let wordTimeline = [], timelineLines = null;
function buildWords(lines) { if (timelineLines === lines) return; timelineLines = lines; wordTimeline = []; lines.forEach((line, i) => { const words = line.text.replace(/\([^)]*\)/g, '').split(/\s+/).map(word => word.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '')).filter(Boolean); const end = lines[i + 1]?.at ?? line.at + 4000; words.forEach((word, n) => wordTimeline.push({ text: word, at: line.at + (end - line.at) * n / words.length })); }); }
function renderWords(lines, index, time) {
  buildWords(lines); if (!wordTimeline.length) return;
  let wordIndex = wordTimeline.findLastIndex(word => word.at <= time); if (wordIndex < 0) wordIndex = 0;
  let view = el.lyrics.querySelector('.word-display');
  if (!view) { view = document.createElement('div'); view.className = 'word-display'; el.lyrics.append(view); }
  const word = wordTimeline[wordIndex];
  if (document.body.dataset.wordLayout !== 'ticker') {
    if (view.dataset.mode !== 'single' || view.dataset.word !== String(wordIndex)) { view.dataset.mode = 'single'; view.dataset.word = String(wordIndex); view.textContent = word.text; }
    return;
  }
  if (view.dataset.mode !== 'ticker') {
    view.dataset.mode = 'ticker'; view.replaceChildren();
    const strip = document.createElement('div'); strip.className = 'word-strip';
    for (const entry of wordTimeline) { const cell = document.createElement('span'), label = document.createElement('span'); cell.className = 'ticker-cell'; label.className = 'ticker-word'; label.textContent = entry.text; cell.append(label); strip.append(cell); }
    view.append(strip); view.dataset.word = ''; view.dataset.placed = '';
  }
  const strip = view.firstElementChild, current = strip.children[wordIndex]; if (!current) return;
  const changed = view.dataset.word !== String(wordIndex);
  if (changed) { strip.querySelector('.word-current')?.classList.remove('word-current'); current.classList.add('word-current'); view.dataset.word = String(wordIndex); }
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const mode = reduced ? 'step' : (document.body.dataset.tickerMotion || 'step');
  if (mode === 'flow' || changed || !view.dataset.placed) {
    let center = current.offsetLeft + current.offsetWidth / 2;
    const next = strip.children[wordIndex + 1];
    if (mode === 'flow' && next) { const duration = Math.max(1, wordTimeline[wordIndex + 1].at - word.at); const progress = Math.max(0, Math.min(1, (time - word.at) / duration)); center += (next.offsetLeft + next.offsetWidth / 2 - center) * progress; }
    const target = view.clientWidth * .28 - center;
    if (!view.dataset.placed) { strip.style.transition = 'none'; strip.style.transform = `translate3d(${target}px,-50%,0)`; void strip.offsetWidth; strip.style.removeProperty('transition'); view.dataset.placed = 'yes'; }
    else strip.style.transform = `translate3d(${target}px,-50%,0)`;
  }
}
function animateTicker() { const track = state?.decks?.[state?.activeDeck]; const key = track && `${track.artist}\u0000${track.title}`; if (track && displayedKey === key && displayedLines.length && document.body.dataset.density === 'word' && document.body.dataset.wordLayout === 'ticker' && Date.now() - state.updatedAt <= 3000) renderWords(displayedLines, activeIndex, position(track)); requestAnimationFrame(animateTicker); }
requestAnimationFrame(animateTicker);
function update(next) { state = next; for (const track of Object.values(next.decks || {})) void ensureLyrics(track); const track = next.decks?.[next.activeDeck]; el.status.textContent = track ? (track.playing ? '' : 'Paused') : 'Waiting for deck'; el.status.className = track ? 'status live' : 'status warn'; if (!track) { currentKey = ''; displayedKey = ''; el.track.textContent = 'Awaiting Rekordbox…'; el.tempo.textContent = ''; el.source.textContent = ''; el.lyrics.innerHTML = '<p class="notice">Waiting for a track in Rekordbox.</p>'; } else render(); }
const events = new EventSource('/events'); events.addEventListener('state', e => update(JSON.parse(e.data))); events.onerror = () => { el.status.textContent = 'Reconnecting'; el.status.className = 'status warn'; };
setInterval(() => { if (!state) return; if (Date.now() - state.updatedAt > 3000) { el.status.textContent = 'Waiting for Rekordbox'; el.status.className = 'status warn'; return; } render(); }, 180);
function settings(open) { el.settings.hidden = !open; el.toggle.setAttribute('aria-expanded', String(open)); if (open) document.querySelector('#density-choice').focus(); else el.toggle.focus(); }
el.toggle.addEventListener('click', () => settings(el.settings.hidden)); document.querySelector('#settings-close').addEventListener('click', () => settings(false));
document.addEventListener('pointerdown', e => { if (!el.settings.hidden && !el.settings.contains(e.target) && !el.toggle.contains(e.target)) settings(false); });
const choices = [...document.querySelectorAll('.theme-option')];
function setTheme(theme) { if (!choices.some(button => button.dataset.choice === theme)) theme = 'geist'; document.body.dataset.theme = theme; choices.forEach(button => button.setAttribute('aria-pressed', String(button.dataset.choice === theme))); try { localStorage.setItem('geist-theme', theme); } catch {} requestAnimationFrame(centerLine); }
choices.forEach(button => button.addEventListener('click', () => setTheme(button.dataset.choice)));
try { setTheme(localStorage.getItem('geist-theme') || 'geist'); } catch { setTheme('geist'); }
const fontChoice = document.querySelector('#font-choice');
function setFont(font) { if (![...fontChoice.options].some(option => option.value === font)) font = 'sans'; document.body.dataset.font = font; fontChoice.value = font; try { localStorage.setItem('geist-font', font); } catch {} requestAnimationFrame(() => { centerLine(); const view = el.lyrics.querySelector('.word-display'); if (view) view.dataset.word = ''; }); }
fontChoice.addEventListener('change', () => setFont(fontChoice.value));
try { setFont(localStorage.getItem('geist-font') || 'sans'); } catch { setFont('sans'); }
const sizeChoice = document.querySelector('#size-choice'), sizeValue = document.querySelector('#size-value');
function setSize(value) { const size = Math.max(60, Math.min(300, Number(value) || 100)); sizeChoice.value = size; sizeValue.textContent = `${size}%`; document.body.style.setProperty('--lyric-size', size / 100); try { localStorage.setItem('geist-size', size); } catch {} requestAnimationFrame(() => { centerLine(); const view = el.lyrics.querySelector('.word-display'); if (view) view.dataset.word = ''; }); }
sizeChoice.addEventListener('input', () => setSize(sizeChoice.value));
document.querySelector('#size-reset').addEventListener('click', () => setSize(100));
try { setSize(localStorage.getItem('geist-size') || 100); } catch { setSize(100); }
const syncSlider = document.querySelector('#sync-offset'), syncValue = document.querySelector('#sync-value');
function setSync(value) { const seconds = Math.max(-1, Math.min(1, Number(value) || 0)); syncOffsetMs = seconds * 1000; syncSlider.value = seconds; syncValue.textContent = `${seconds > 0 ? '+' : ''}${seconds.toFixed(2)} s`; try { localStorage.setItem('geist-sync-offset', seconds); } catch {} render(); }
syncSlider.addEventListener('input', () => setSync(syncSlider.value));
document.querySelector('#sync-reset').addEventListener('click', () => setSync(0));
try { setSync(localStorage.getItem('geist-sync-offset') || 0); } catch { setSync(0); }
const caseChoice = document.querySelector('#case-choice');
function setCase(value) { if (!['original', 'uppercase'].includes(value)) value = 'original'; document.body.dataset.letterCase = value; caseChoice.value = value; try { localStorage.setItem('geist-case', value); } catch {} requestAnimationFrame(() => { centerLine(); const view = el.lyrics.querySelector('.word-display'); if (view) view.dataset.word = ''; }); }
caseChoice.addEventListener('change', () => setCase(caseChoice.value));
try { setCase(localStorage.getItem('geist-case') || 'original'); } catch { setCase('original'); }
const motionChoice = document.querySelector('#motion-choice');
function setMotion(motion) { if (![...motionChoice.options].some(option => option.value === motion)) motion = 'instant'; document.body.dataset.motion = motion; motionChoice.value = motion; try { localStorage.setItem('geist-motion', motion); } catch {} }
motionChoice.addEventListener('change', () => setMotion(motionChoice.value));
try { if (!localStorage.getItem('geist-instant-default-v1')) { localStorage.setItem('geist-motion', 'instant'); localStorage.setItem('geist-ticker-motion', 'step'); localStorage.setItem('geist-word-blink', 'off'); localStorage.setItem('geist-instant-default-v1', '1'); } setMotion(localStorage.getItem('geist-motion') || 'instant'); } catch { setMotion('instant'); }
const densityChoice = document.querySelector('#density-choice');
function setDensity(density) { if (![...densityChoice.options].some(option => option.value === density)) density = 'full'; document.body.dataset.density = density; densityChoice.value = density; document.querySelector('#word-settings').hidden = density !== 'word'; document.querySelector('#line-settings').hidden = density === 'word'; try { localStorage.setItem('geist-density', density); } catch {} if (density !== 'word') el.lyrics.querySelector('.word-display')?.remove(); activeIndex = -1; requestAnimationFrame(() => { render(); centerLine(); }); }
densityChoice.addEventListener('change', () => setDensity(densityChoice.value));
try { setDensity(localStorage.getItem('geist-density') || 'full'); } catch { setDensity('full'); }
const wordLayout = document.querySelector('#word-layout');
function setWordLayout(value) { if (!['single', 'ticker'].includes(value)) value = 'single'; document.body.dataset.wordLayout = value; wordLayout.value = value; try { localStorage.setItem('geist-word-layout', value); } catch {} el.lyrics.querySelector('.word-display')?.remove(); render(); }
wordLayout.addEventListener('change', () => setWordLayout(wordLayout.value));
try { setWordLayout(localStorage.getItem('geist-word-layout') || 'single'); } catch { setWordLayout('single'); }
function bindSetting(id, key, fallback, apply) { const control = document.getElementById(id); const update = () => { apply(control.value); try { localStorage.setItem(key, control.value); } catch {} }; try { control.value = localStorage.getItem(key) || fallback; } catch { control.value = fallback; } control.addEventListener(control.type === 'range' ? 'input' : 'change', update); update(); }
bindSetting('ticker-motion', 'geist-ticker-motion', 'step', value => { document.body.dataset.tickerMotion = value; const view = el.lyrics.querySelector('.word-display'); if (view) view.dataset.word = ''; });
bindSetting('word-scale', 'geist-word-scale', '100', value => { const scale = Math.max(1, Number(value) / 100); document.body.style.setProperty('--word-scale', scale); document.body.style.setProperty('--word-inverse', 1 / scale); document.getElementById('word-scale-value').textContent = `${value}%`; const view = el.lyrics.querySelector('.word-display'); if (view) view.dataset.word = ''; });
document.querySelector('#word-scale-reset').addEventListener('click', () => { const slider = document.querySelector('#word-scale'); slider.value = '100'; slider.dispatchEvent(new Event('input', { bubbles: true })); });
bindSetting('word-blink', 'geist-word-blink', 'off', value => { document.body.dataset.wordBlink = value; });
const effectsChoice = document.querySelector('#effects-choice');
function setEffects(effect) { if (![...effectsChoice.options].some(option => option.value === effect)) effect = 'off'; document.body.dataset.effects = effect; effectsChoice.value = effect; try { localStorage.setItem('geist-effects', effect); } catch {} }
effectsChoice.addEventListener('change', () => setEffects(effectsChoice.value));
try { setEffects(localStorage.getItem('geist-effects') || 'off'); } catch { setEffects('off'); }
async function fullscreen() { try { if (document.fullscreenElement) await document.exitFullscreen(); else await document.documentElement.requestFullscreen(); } catch {} }
document.querySelector('#fullscreen').addEventListener('click', fullscreen);
document.addEventListener('keydown', e => { if (e.key === 'Escape' && !el.settings.hidden) settings(false); if (e.key.toLowerCase() === 'f' && !e.metaKey && !e.ctrlKey && !e.altKey) fullscreen(); });
window.addEventListener('resize', () => { centerLine(); const view = el.lyrics.querySelector('.word-display'); if (view) view.dataset.word = ''; });
