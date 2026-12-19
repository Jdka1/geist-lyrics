const el = { lyrics: document.querySelector('#lyrics'), track: document.querySelector('#track'), status: document.querySelector('#status'), settings: document.querySelector('#settings'), toggle: document.querySelector('#settings-toggle') };
let state, lyricCache = new Map(), currentLyrics, displayedLyrics, activeIndex = -1, firstPlacement = true;
function parseLrc(raw) { return (raw || '').split(/\r?\n/).flatMap(line => { const text = line.replace(/(?:\[\d{1,2}:\d{2}(?:\.\d{1,3})?\])+/g, '').trim(); return [...line.matchAll(/\[(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?\]/g)].map(m => ({ at: (+m[1] * 60 + +m[2]) * 1000 + +(m[3] || 0).padEnd(3, '0'), text })); }).filter(x => x.text).sort((a,b) => a.at-b.at); }
let syncOffsetMs = 0;
// Rekordbox truncates elapsed time to 0.1 s and samples arrive ~33 ms late, so
// extrapolating the latest sample lagged by ~90 ms; the converged clock does not.
function position(track) { return deckTime(state.activeDeck, track) - syncOffsetMs; }
function ensureLyrics(track) {
  const key = `${track.artist}\u0000${track.title}`;
  const durationMs = Number(track.durationMs) || 0;
  const recordings = lyricCache.get(key) || [];
  const cached = recordings.find(recording => Math.abs(recording.durationMs - durationMs) <= 200);
  if (cached) return cached;
  const recording = { durationMs, polls: 0 };
  const load = async () => {
    try {
      const query = new URLSearchParams({ artist: track.artist || '', title: track.title, durationMs, bpm: baseBpm(track) || 0 });
      const response = await fetch(`/api/lyrics?${query}`);
      if (!response.ok) throw new Error(`Lyrics request failed: ${response.status}`);
      const data = await response.json();
      return { lines: data.timedLines || parseLrc(data.syncedLyrics), words: data.timedWords || [], guided: data.guidedWords || [], wordSource: data.wordSource, alignment: data.alignment };
    } catch {
      return { lines: [], words: [], retry: true };
    }
  };
  // While the server aligns the local recording, keep showing what exists and swap in the result when ready.
  const poll = lyrics => { if (lyrics.retry || (lyrics.alignment?.state === 'pending' && recording.polls++ < 120)) setTimeout(() => load().then(next => { recording.ready = Promise.resolve(next); poll(next); }), 5000); };
  recording.ready = load();
  recording.ready.then(poll);
  recordings.push(recording);
  lyricCache.set(key, recordings);
  return recording;
}
function activeTrack() { return state?.decks?.[state.activeDeck]; }
function wordMode() { return ['word', 'word-estimate', 'phrase', 'phrase-estimate'].includes(document.body.dataset.density); }
function phraseMode() { return document.body.dataset.density?.startsWith('phrase'); }
function centerLine() { const roll = el.lyrics.querySelector('.lyric-roll'), line = roll?.children[activeIndex]; if (!line) return; const y = el.lyrics.clientHeight / 2 - line.offsetTop - line.offsetHeight / 2; if (firstPlacement) { roll.style.transition = 'none'; roll.style.transform = `translate3d(0, ${y}px, 0)`; void roll.offsetHeight; roll.style.removeProperty('transition'); firstPlacement = false; } else { roll.style.transform = `translate3d(0, ${y}px, 0)`; } }
function displayLines(lines) { activeIndex = -1; firstPlacement = true; el.lyrics.replaceChildren(); if (!lines.length) { const notice = document.createElement('p'); notice.className = 'notice'; notice.textContent = 'No time-synced lyrics are available for this track.'; el.lyrics.append(notice); return; } const roll = document.createElement('div'); roll.className = 'lyric-roll'; for (const line of lines) { const row = document.createElement('p'); row.className = 'line distant'; row.textContent = line.text; roll.append(row); } el.lyrics.append(roll); }
let currentSong;
async function render() {
 const track = activeTrack();
 if (!track?.title) return;
 const recording = ensureLyrics(track);
 if (recording !== currentLyrics) {
   // A new song starts with no manual sync offset (a page reload keeps it).
   const song = `${track.artist}\n${track.title}`;
   const changed = currentSong && song !== currentSong;
   currentSong = song;
   currentLyrics = recording;
   if (changed && syncOffsetMs) setSync(0);
   currentLyrics = recording;
   displayedLyrics = undefined;
   el.track.textContent = track.artist ? `${track.artist} — ${track.title}` : track.title;
   el.lyrics.replaceChildren();
 }
 const lyrics = await recording.ready;
 if (recording !== currentLyrics) return;
 const { lines } = lyrics;
 if (displayedLyrics !== lyrics) {
   displayedLyrics = lyrics;
   displayLines(lines);
   labelWordTimingOption(lyrics);
 }
 if (wordMode()) return;
 el.lyrics.querySelector('.notice')?.removeAttribute('hidden');
 if (!lines.length) return;
 let index = lines.findLastIndex(line => line.at <= position(activeTrack())); if (index < 0) index = 0; const roll = el.lyrics.querySelector('.lyric-roll'); if (index === activeIndex) return; const old = activeIndex; activeIndex = index; for (const i of new Set([old - 1, old, old + 1, index - 1, index, index + 1])) { const row = roll.children[i]; if (row) row.className = `line ${i === index ? 'current' : i === index - 1 ? 'previous' : i === index + 1 ? 'next' : 'distant'}`; } requestAnimationFrame(() => { centerLine(); if (old >= 0 && document.body.dataset.motion === 'fade' && !matchMedia('(prefers-reduced-motion: reduce)').matches) { roll.getAnimations().forEach(animation => animation.cancel()); roll.animate([{ opacity: .2 }, { opacity: 1 }], { duration: 550, easing: 'ease-out' }); } });
}

function cleanWordTimeline(words) {
  let parentheses = 0;
  return words.flatMap(word => {
    let text = '';
    for (const character of word.text) {
      if (character === '(') { parentheses++; continue; }
      if (character === ')' && parentheses) { parentheses--; continue; }
      if (!parentheses) text += character;
    }
    text = text.replace(/^[^\p{L}\p{N}'’]+|[^\p{L}\p{N}'’]+$/gu, '').trim();
    return /[\p{L}\p{N}]/u.test(text) ? [{ ...word, text }] : [];
  });
}

function cleanWords(text) {
  return text.replace(/\([^)]*\)/g, '').split(/\s+/)
    .map(word => word.replace(/^[^\p{L}\p{N}'’]+/u, '')).filter(word => /[\p{L}\p{N}]/u.test(word)); // trailing punctuation marks phrase ends
}

function labelWordTimingOption(lyrics) {
  const available = !lyrics || lyrics.words.length > 0;
  const aligning = lyrics?.alignment?.state === 'pending';
  const suffix = available ? '' : aligning ? ' — aligning to this recording…' : ' — unavailable for this song';
  document.querySelector('#density-choice option[value="word"]').textContent = `1 word (recording timings${suffix})`;
  document.querySelector('#density-choice option[value="phrase"]').textContent = `Few words (recording timings${suffix})`;
}

function estimateWords(lines) {
  return lines.flatMap((line, i) => {
    const words = cleanWords(line.text);
    const end = lines[i + 1]?.at ?? line.at + 4000;
    return words.map((text, n) => ({ text, at: line.at + (end - line.at) * n / words.length, line: i }));
  });
}

function indexWords(words, lines) {
  let line = 0;
  return words.map(word => {
    while (line + 1 < lines.length && lines[line + 1].at <= word.at) line++;
    return { ...word, line };
  });
}

function previewParts(timeline, index, current, first = index) {
  const mode = document.body.dataset.preview;
  if (!mode || mode === 'off') return null;
  const upcoming = index + 1; // index is the last word on screen, first the first
  const anchor = timeline[current ? index : upcoming];
  if (!anchor) return null;
  const lineWords = line => timeline.filter(word => word.line === line);
  if (mode === 'next-words') return upcoming < timeline.length ? { place: 'below', words: timeline.slice(upcoming, upcoming + 4).map(word => ({ text: word.text })) } : null;
  if (mode === 'full-line') return { place: 'below', words: lineWords(anchor.line).map(word => { const n = timeline.indexOf(word); return { text: word.text, on: current && n >= first && n <= index }; }) };
  if (mode === 'rest-of-line') {
    const rest = timeline.slice(upcoming).filter(word => word.line === anchor.line);
    if (rest.length) return { place: 'below', words: rest.map(word => ({ text: word.text })) };
    const next = timeline[upcoming]; // end of the line: read ahead into the next line
    return next ? { place: 'below', words: lineWords(next.line).map(word => ({ text: word.text })) } : null;
  }
  if (mode === 'next-line') {
    const next = timeline.find(word => word.line > anchor.line);
    return next ? { place: 'bottom', words: lineWords(next.line).map(word => ({ text: word.text })) } : null;
  }
  return null;
}

// Few-words mode: each lyric line is split into balanced phrases of at most phraseCount words,
// so a 4-word line at max 3 becomes 2+2 rather than 3+1. A phrase appears when its first word starts.
let phraseCount = 3;
function phraseStarts(timeline) {
  const starts = new Uint8Array(timeline.length);
  for (let i = 0; i < timeline.length;) {
    let end = i;
    while (end + 1 < timeline.length && timeline[end + 1].line === timeline[i].line) end++;
    const n = end - i + 1, chunks = Math.ceil(n / phraseCount);
    for (let c = 0; c < chunks; c++) starts[i + Math.round(c * n / chunks)] = 1;
    i = end + 1;
  }
  return starts;
}
function phraseRange(timeline, index) {
  const starts = timeline.phraseStarts?.count === phraseCount ? timeline.phraseStarts : (timeline.phraseStarts = Object.assign(phraseStarts(timeline), { count: phraseCount }));
  let first = index, last = index;
  while (first > 0 && !starts[first]) first--;
  while (last + 1 < timeline.length && !starts[last + 1]) last++;
  return [first, last];
}

let stripCount = 6;
function fillStrip(target, words, previous) {
  target.replaceChildren(...words.map(word => {
    const span = document.createElement('span');
    span.textContent = word.text;
    if (previous && word.line !== previous.line) span.className = 'line-start';
    previous = word;
    return span;
  }));
}
function renderStrip(view, timeline, index, last = index) {
  const mode = document.body.dataset.preview;
  const count = mode?.startsWith('strip-') ? stripCount : 0;
  const key = count ? `${mode}:${index}:${last}` : '';
  const before = view.querySelector('.word-before'), after = view.querySelector('.word-after');
  if (before.dataset.key === key) return;
  before.dataset.key = key;
  const start = Math.max(0, index - count);
  fillStrip(before, count ? timeline.slice(start, index) : [], timeline[start - 1]);
  fillStrip(after, count ? timeline.slice(last + 1, last + 1 + count) : [], timeline[last]);
}

function renderWords(track) {
  const { lines, words } = displayedLyrics;
  const density = document.body.dataset.density;
  const estimate = density.endsWith('-estimate'); // never fall back silently
  // Estimates follow Rekordbox's vocal detection for this recording when it is available.
  const timeline = estimate
    ? (displayedLyrics.estimatedWords ??= cleanWordTimeline(displayedLyrics.guided?.length ? displayedLyrics.guided : estimateWords(lines)))
    : (displayedLyrics.indexedWords ??= cleanWordTimeline(indexWords(words, lines)));
  let notice = el.lyrics.querySelector('.word-notice');
  if (!timeline.length && !notice) {
    notice = document.createElement('p');
    notice.className = 'notice word-notice';
    notice.textContent = estimate ? 'No time-synced lyrics are available for this track.' : displayedLyrics.alignment?.state === 'pending' ? 'Measuring word timings from this recording…' : `This song has no recording word timings. Choose “${phraseMode() ? 'Few words' : '1 word'} (estimated)” to use estimated timing.`;
    el.lyrics.append(notice);
  }
  let view = el.lyrics.querySelector('.word-display');
  if (!timeline.length) { view?.remove(); return; }
  if (!view) {
    view = document.createElement('div');
    view.className = 'word-display';
    view.dataset.mode = 'single';
    view.innerHTML = '<p class="word-before" aria-hidden="true"></p><span class="word-main"></span><p class="word-after" aria-hidden="true"></p><p class="word-preview" aria-hidden="true"></p>';
    el.lyrics.append(view);
  }
  const time = position(track);
  let first, last, text;
  const main = view.querySelector('.word-main');
  first = last = Math.max(0, timeline.findLastIndex(word => word.at <= time));
  if (phraseMode()) [first, last] = phraseRange(timeline, first);
  text = timeline.slice(first, last + 1).map(word => word.text).join(' ');
  if (main.textContent !== text) main.textContent = text;
  const current = Boolean(text);
  renderStrip(view, timeline, first, last);
  const parts = previewParts(timeline, last, current, first);
  const key = parts ? `${parts.place}\u0000${parts.words.map(part => (part.on ? '*' : '') + part.text).join('\u0000')}` : '';
  const preview = view.querySelector('.word-preview');
  if (preview.dataset.key === key) return;
  preview.dataset.key = key;
  preview.hidden = !parts;
  preview.dataset.place = parts?.place || '';
  preview.replaceChildren(...(parts?.words || []).flatMap((part, n) => {
    const span = document.createElement('span');
    span.textContent = part.text;
    if (part.on) span.className = 'on';
    return n ? [' ', span] : [span];
  }));
}

function updateWords() {
  const track = activeTrack();
  if (track && displayedLyrics && wordMode() && Date.now() - state.updatedAt <= 3000) renderWords(track);
  requestAnimationFrame(updateWords);
}
requestAnimationFrame(updateWords);

function update(next) { state = next; feedClocks(next); updateLocks(); for (const track of Object.values(next.decks || {})) if (track?.title) ensureLyrics(track); const track = activeTrack(); setStatus(track ? (track.playing ? '' : 'Paused') : 'Waiting for deck', track ? 'live' : 'warn'); if (!track) { if (el.lyrics.dataset.empty) return; el.lyrics.dataset.empty = '1'; currentLyrics = undefined; displayedLyrics = undefined; el.track.textContent = 'Awaiting Rekordbox…'; el.lyrics.innerHTML = '<p class="notice">Waiting for a track in Rekordbox.</p>'; } else { delete el.lyrics.dataset.empty; render(); } }
// Deck state arrives ~30 times a second; only touch the DOM when the status changes.
function setStatus(text, kind) { if (el.status.textContent !== text) el.status.textContent = text; if (el.status.className !== `status ${kind}`) el.status.className = `status ${kind}`; }
const events = new EventSource('/events'); events.addEventListener('state', e => update(JSON.parse(e.data))); events.addEventListener('audio', e => onAudio(JSON.parse(e.data))); events.onerror = () => setStatus('Reconnecting', 'warn');
setInterval(() => { if (!state) return; if (Date.now() - state.updatedAt > 3000) { setStatus('Waiting for Rekordbox', 'warn'); return; } render(); }, 180);
function settings(open) { el.settings.hidden = !open; el.toggle.setAttribute('aria-expanded', String(open)); if (open) document.querySelector('#density-choice').focus(); else el.toggle.focus(); }
el.toggle.addEventListener('click', () => settings(el.settings.hidden)); document.querySelector('#settings-close').addEventListener('click', () => settings(false));
document.addEventListener('pointerdown', e => { if (!el.settings.hidden && !el.settings.contains(e.target) && !el.toggle.contains(e.target)) settings(false); });
const choices = [...document.querySelectorAll('.theme-option')];
// The header button cycles only the moody themes; the louder party themes stay in Display settings.
const moodyThemes = ['geist', 'dusk', 'crimson', 'velvet', 'wine', 'bruise', 'plum', 'ultraviolet', 'indigo', 'nightshade', 'steel'], themeCycle = document.querySelector('#theme-cycle'), themeName = document.querySelector('#theme-name');
function setTheme(theme) { if (!choices.some(button => button.dataset.choice === theme)) theme = 'geist'; document.body.dataset.theme = theme; choices.forEach(button => button.setAttribute('aria-pressed', String(button.dataset.choice === theme))); const name = choices.find(button => button.dataset.choice === theme).querySelector('strong').textContent; themeName.textContent = name; themeCycle.setAttribute('aria-label', `Color theme: ${name}. Switch to the next moody theme`); try { localStorage.setItem('geist-theme', theme); } catch {} requestAnimationFrame(centerLine); }
choices.forEach(button => button.addEventListener('click', () => setTheme(button.dataset.choice)));
themeCycle.addEventListener('click', () => setTheme(moodyThemes[(moodyThemes.indexOf(document.body.dataset.theme) + 1) % moodyThemes.length]));
try { setTheme(localStorage.getItem('geist-theme') || 'geist'); } catch { setTheme('geist'); }
const fontChoice = document.querySelector('#font-choice');
const fontFamilies = { sans: 'Inter,ui-sans-serif,system-ui,sans-serif', serif: 'Georgia,serif', condensed: '"Arial Narrow","Helvetica Neue",sans-serif', mono: 'ui-monospace,"SF Mono",Menlo,monospace', rounded: '"Arial Rounded MT Bold","Trebuchet MS",sans-serif', geometric: 'Futura,"Century Gothic",sans-serif', classic: 'Baskerville,"Palatino Linotype",serif', slab: 'Rockwell,"Courier New",serif', display: 'Impact,"Arial Black",sans-serif', handwritten: '"Bradley Hand","Comic Sans MS",cursive', stencil: 'Stencil,"Arial Black",sans-serif', chalk: 'Chalkduster,"Marker Felt",fantasy', marker: '"Marker Felt","Comic Sans MS",cursive', script: '"Brush Script MT","Apple Chancery",cursive', retro: 'Cooper,"Cooper Black",Georgia,serif', typewriter: '"American Typewriter",Courier,monospace', orbitron: 'Orbitron,sans-serif', audiowide: 'Audiowide,sans-serif', michroma: 'Michroma,sans-serif', terminal: '"Share Tech Mono",monospace', lcd: 'VT323,monospace', arcade: '"Press Start 2P",monospace', tektur: '"Tektur",sans-serif', oxanium: '"Oxanium",sans-serif', aldrich: '"Aldrich",sans-serif', bruno: '"Bruno Ace SC",sans-serif', zendots: '"Zen Dots",sans-serif', wallpoet: '"Wallpoet",sans-serif', majormono: '"Major Mono Display",sans-serif', silkscreen: '"Silkscreen",sans-serif', monoton: '"Monoton",sans-serif', glitch: '"Rubik Glitch",sans-serif' };
// Native macOS menus ignore option fonts, so the typeface menu is a small listbox that shows each sample in its own face.
const fontPicker = document.createElement('div'), fontButton = document.createElement('button'), fontList = document.createElement('ul');
fontPicker.className = 'font-picker';
fontButton.type = 'button'; fontButton.className = 'font-picker-button'; fontButton.setAttribute('aria-haspopup', 'listbox'); fontButton.setAttribute('aria-expanded', 'false'); fontButton.setAttribute('aria-label', 'Lyric typeface');
fontList.className = 'font-picker-list'; fontList.setAttribute('role', 'listbox'); fontList.tabIndex = -1; fontList.hidden = true;
for (const option of fontChoice.options) {
  const item = document.createElement('li');
  item.setAttribute('role', 'option'); item.dataset.value = option.value; item.textContent = option.textContent; item.style.fontFamily = fontFamilies[option.value] || '';
  fontList.append(item);
}
fontChoice.hidden = true; fontChoice.after(fontPicker); fontPicker.append(fontButton, fontList);
document.querySelector('label[for=font-choice]')?.setAttribute('for', '');
function openFontList(open) {
  fontList.hidden = !open; fontButton.setAttribute('aria-expanded', String(open));
  if (open) { const selected = fontList.querySelector('[aria-selected=true]') || fontList.firstElementChild; selected.classList.add('active'); selected.scrollIntoView({ block: 'nearest' }); fontList.focus(); }
}
function pickFont(value) { openFontList(false); fontButton.focus(); if (value !== fontChoice.value) { fontChoice.value = value; fontChoice.dispatchEvent(new Event('change')); } }
function updateFontPicker() {
  const option = fontChoice.selectedOptions[0];
  fontButton.textContent = option?.textContent || ''; fontButton.style.fontFamily = fontFamilies[fontChoice.value] || '';
  for (const item of fontList.children) item.setAttribute('aria-selected', String(item.dataset.value === fontChoice.value));
}
fontButton.addEventListener('click', () => openFontList(fontList.hidden));
fontList.addEventListener('click', e => { const item = e.target.closest('li'); if (item) pickFont(item.dataset.value); });
fontList.addEventListener('pointermove', e => { const item = e.target.closest('li'); if (!item) return; fontList.querySelector('.active')?.classList.remove('active'); item.classList.add('active'); });
fontList.addEventListener('keydown', e => {
  const items = [...fontList.children], active = fontList.querySelector('.active'), at = items.indexOf(active);
  const move = { ArrowDown: 1, ArrowUp: -1 }[e.key];
  if (move) { e.preventDefault(); const next = items[Math.max(0, Math.min(items.length - 1, at + move))]; active?.classList.remove('active'); next.classList.add('active'); next.scrollIntoView({ block: 'nearest' }); }
  else if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); if (active) pickFont(active.dataset.value); }
  else if (e.key === 'Escape' || e.key === 'Tab') { e.preventDefault(); e.stopPropagation(); openFontList(false); fontButton.focus(); }
});
document.addEventListener('pointerdown', e => { if (!fontList.hidden && !fontPicker.contains(e.target)) openFontList(false); });
function setFont(font) { if (![...fontChoice.options].some(option => option.value === font)) font = 'sans'; document.body.dataset.font = font; fontChoice.value = font; updateFontPicker(); try { localStorage.setItem('geist-font', font); } catch {} requestAnimationFrame(() => { centerLine(); }); }
fontChoice.addEventListener('change', () => setFont(fontChoice.value));
try { setFont(localStorage.getItem('geist-font') || 'sans'); } catch { setFont('sans'); }
const sizeChoice = document.querySelector('#size-choice'), sizeValue = document.querySelector('#size-value');
function setSize(value) { const size = Math.max(60, Math.min(300, Number(value) || 100)); sizeChoice.value = size; sizeValue.textContent = `${size}%`; document.body.style.setProperty('--lyric-size', size / 100); try { localStorage.setItem('geist-size', size); } catch {} requestAnimationFrame(() => { centerLine(); }); }
sizeChoice.addEventListener('input', () => setSize(sizeChoice.value));
document.querySelector('#size-reset').addEventListener('click', () => setSize(100));
try { setSize(localStorage.getItem('geist-size') || 100); } catch { setSize(100); }
const syncSlider = document.querySelector('#sync-offset'), syncValue = document.querySelector('#sync-value');
function setSync(value) { const seconds = Math.max(-1, Math.min(1, Number(value) || 0)); syncOffsetMs = seconds * 1000; syncSlider.value = seconds; syncValue.textContent = `${seconds > 0 ? '+' : ''}${seconds.toFixed(2)} s`; try { localStorage.setItem('geist-sync-offset', seconds); } catch {} render(); }
syncSlider.addEventListener('input', () => setSync(syncSlider.value));
document.querySelector('#sync-reset').addEventListener('click', () => setSync(0));
try { setSync(localStorage.getItem('geist-sync-offset') || 0); } catch { setSync(0); }
const caseChoice = document.querySelector('#case-choice');
function setCase(value) { if (!['original', 'uppercase'].includes(value)) value = 'original'; document.body.dataset.letterCase = value; caseChoice.value = value; try { localStorage.setItem('geist-case', value); } catch {} requestAnimationFrame(() => { centerLine(); }); }
caseChoice.addEventListener('change', () => setCase(caseChoice.value));
try { setCase(localStorage.getItem('geist-case') || 'original'); } catch { setCase('original'); }
const motionChoice = document.querySelector('#motion-choice');
function setMotion(motion) { if (![...motionChoice.options].some(option => option.value === motion)) motion = 'glide'; document.body.dataset.motion = motion; motionChoice.value = motion; try { localStorage.setItem('geist-motion', motion); } catch {} }
motionChoice.addEventListener('change', () => setMotion(motionChoice.value));
try { if (!localStorage.getItem('geist-line-glide-v1')) { localStorage.setItem('geist-motion', 'glide'); localStorage.setItem('geist-line-glide-v1', '1'); } setMotion(localStorage.getItem('geist-motion') || 'glide'); } catch { setMotion('glide'); }
const densityChoice = document.querySelector('#density-choice');
function setDensity(density) { if (![...densityChoice.options].some(option => option.value === density)) density = 'full'; document.body.dataset.density = density; densityChoice.value = density; document.querySelector('#line-settings').hidden = wordMode(); document.querySelector('#word-settings').hidden = !wordMode(); document.querySelector('#phrase-settings').hidden = !phraseMode(); try { localStorage.setItem('geist-density', density); } catch {} el.lyrics.querySelector('.word-display')?.remove(); el.lyrics.querySelector('.word-notice')?.remove(); activeIndex = -1; requestAnimationFrame(() => { render(); centerLine(); }); }
densityChoice.addEventListener('change', () => setDensity(densityChoice.value));
try { setDensity(localStorage.getItem('geist-density') || 'full'); } catch { setDensity('full'); }
const previewChoice = document.querySelector('#preview-choice');
function setPreview(preview) { if (![...previewChoice.options].some(option => option.value === preview)) preview = 'full-line'; document.body.dataset.preview = preview; previewChoice.value = preview; document.querySelector('#strip-settings').hidden = !preview.startsWith('strip-'); try { localStorage.setItem('geist-word-preview', preview); } catch {} }
previewChoice.addEventListener('change', () => setPreview(previewChoice.value));
try { setPreview(localStorage.getItem('geist-word-preview') || 'full-line'); } catch { setPreview('full-line'); }
const effectsChoice = document.querySelector('#effects-choice');
function setEffects(effect) { if (![...effectsChoice.options].some(option => option.value === effect)) effect = 'off'; document.body.dataset.effects = effect; effectsChoice.value = effect; document.querySelector('#strobe-settings').hidden = effect !== 'strobe'; document.querySelector('#mosaic-settings').hidden = effect !== 'mosaic'; try { localStorage.setItem('geist-effects', effect); } catch {} }
effectsChoice.addEventListener('change', () => setEffects(effectsChoice.value));
try { const effect = localStorage.getItem('geist-effects') || ''; if (effect.startsWith('trance-')) { localStorage.setItem('geist-trance', effect.slice(7)); localStorage.setItem('geist-effects', 'off'); } } catch {}
try { if (!localStorage.getItem('geist-beat-strobe-v1')) { if (localStorage.getItem('geist-effects') === 'strobe') localStorage.setItem('geist-effects', 'off'); localStorage.setItem('geist-beat-strobe-v1', '1'); } setEffects(localStorage.getItem('geist-effects') || 'off'); } catch { setEffects('off'); }

// Strobe: follows Rekordbox's analysed beat grid, locked to the kicks in its audio when the
// audio helper can hear them, and timed for when the frame is seen and the beat is heard.
const strobe = { division: 1, intensity: .9, duty: .2, offsetMs: 0 };
function strobeSetting(id, key, { parse, format, store, fallback, apply }) {
  const input = document.querySelector(`#${id}`), output = document.querySelector(`#${id}-value`);
  const set = value => { const parsed = parse(value, fallback); input.value = String(parsed.input); strobe[key] = parsed.value; if (output) output.textContent = format(parsed.input); apply?.(parsed.value); try { localStorage.setItem(store, parsed.input); } catch {} };
  input.addEventListener(input.tagName === 'SELECT' ? 'change' : 'input', () => set(input.value));
  document.querySelector(`#${id}-reset`)?.addEventListener('click', () => set(fallback));
  try { set(localStorage.getItem(store) ?? fallback); } catch { set(fallback); }
}
const clampNumber = (min, max, scale = 1) => (value, fallback) => { const number = Number(value); const input = Math.max(min, Math.min(max, Number.isFinite(number) ? number : fallback)); return { input, value: input * scale }; };
strobeSetting('strobe-division', 'division', { parse: (value, fallback) => { const input = ['dynamic', '0.125', '0.25', '0.5', '1', '2', '4'].includes(String(value)) ? String(value) : fallback; return { input, value: input === 'dynamic' ? 'dynamic' : Number(input) }; }, format: String, store: 'geist-strobe-division', fallback: '1' });
strobeSetting('strobe-intensity', 'intensity', { parse: clampNumber(15, 100, .01), format: value => `${value}%`, store: 'geist-strobe-intensity', fallback: 90, apply: value => document.body.style.setProperty('--strobe-intensity', value) });
try { if (!localStorage.getItem('geist-strobe-length-v4')) { localStorage.removeItem('geist-strobe-length'); localStorage.setItem('geist-strobe-length-v4', '1'); } } catch {}
strobeSetting('strobe-length', 'duty', { parse: clampNumber(2, 60, .01), format: value => `${value}%`, store: 'geist-strobe-length', fallback: 20 });
// Speaker latency is now compensated automatically, so an old manual offset would count it twice.
try { if (!localStorage.getItem('geist-strobe-offset-v2')) { localStorage.removeItem('geist-strobe-offset'); localStorage.setItem('geist-strobe-offset-v2', '1'); } } catch {}
strobeSetting('strobe-offset', 'offsetMs', { parse: clampNumber(-300, 300), format: value => `${value > 0 ? '+' : ''}${value} ms`, store: 'geist-strobe-offset', fallback: 0 });

// ---- Deck clock ----
// Rekordbox's elapsed label truncates to 0.1 s and is sometimes redrawn late (it has been seen
// holding a value for 200 ms), but it never shows a position the deck has not reached. So every
// reading v taken at time s proves offset >= v - rate*s, and the clock follows the upper envelope
// of those bounds over the last few seconds: late or frozen labels cannot drag it back.
const clocks = {};
const CLOCK_WINDOW_MS = 3000;
function feedClocks(next) {
  const at = next.sampledAt || next.updatedAt;
  for (const [name, track] of Object.entries(next.decks || {})) {
    if (!track) { delete clocks[name]; continue; }
    const rate = track.tempo || 1, bound = track.positionMs - at * rate;
    let c = clocks[name];
    if (c && (!track.playing || !c.playing || c.rate !== rate || c.title !== track.title)) c = null;
    // Far ahead is a jump forward (cue, beat jump). Far behind for ~0.1 s is a jump back or a loop:
    // a frozen label falls behind by at most ~0.2 s.
    if (c && bound > c.offset + 150) c = null;
    if (c && bound + 100 < c.offset - 200) { if (++c.behind >= 3) c = null; } else if (c) c.behind = 0;
    if (!c) { clocks[name] = { rate, title: track.title, playing: track.playing, bounds: [[at, bound]], label: track.positionMs, ticked: false, offset: bound + 50, behind: 0, since: at }; continue; }
    if (track.positionMs !== c.label) { c.label = track.positionMs; c.ticked = true; }
    c.bounds.push([at, bound]);
    while (c.bounds[0][0] < at - CLOCK_WINDOW_MS) c.bounds.shift();
    let top = -Infinity; for (const [, value] of c.bounds) if (value > top) top = value;
    // Until the label first ticks, the one reading may be up to 100 ms old: use its midpoint.
    c.offset = c.ticked ? top : top + 50;
  }
}

// ---- Speaker latency and audio lock ----
// The audio helper (bridge/AudioClock.swift) reports the latency of the device Rekordbox plays
// through (Bluetooth earbuds add ~270 ms) and the kicks it detects in Rekordbox's own output,
// timestamped where the audio enters that device. A kick heard at T entered it at T - latency.
// Locking the beat grid to those kicks frees the strobe from how promptly Rekordbox redraws
// its time label; the label still says which beat it is.
const audio = { output: null, tap: null, calibration: null, at: 0, onsets: [] };
function outputLatencyMs() { return audio.output?.presentationMs ?? 0; }
// How far Rekordbox's label runs ahead of the audio entering the device. Rekordbox already corrects
// its display for the device's latency: measured on Bluetooth earbuds (273 ms), the label ran ~15 ms
// ahead of what was heard, i.e. one device buffer plus Rekordbox's 128-frame buffer. The audio lock
// measures what is left over and remembers it; a leftover bigger than 60 ms would be a lock on the
// wrong beat, so it is never learned.
const labelLead = { value: null, saved: null, savedAt: 0 };
try { const stored = localStorage.getItem('geist-label-lead-residual'); if (stored !== null && Math.abs(Number(stored)) <= 60) labelLead.value = labelLead.saved = Number(stored); } catch {}
function labelLeadModelMs() { const o = audio.output; return o ? (o.bufferFrames + 128) / o.sampleRate * 1000 - o.presentationMs : 0; }
function labelLeadMs() { return labelLeadModelMs() + (labelLead.value ?? 0); }
function nearestBeat(grid, track, x) {
  const beats = grid.beats;
  if (beats?.length >= 2) {
    if (x <= beats[0].at) { const period = beats[1].at - beats[0].at; return beats[0].at - Math.round((beats[0].at - x) / period) * period; }
    const i = lastBeat(beats, x), a = beats[i].at, b = beats[i + 1]?.at;
    if (b === undefined) { const period = a - beats[i - 1].at; return a + Math.round((x - a) / period) * period; }
    return x - a < b - x ? a : b;
  }
  const period = 60000 / baseBpm(track); return Math.round(x / period) * period; // same phase as flashAt's BPM fallback
}
const locks = {};
const lockPosition = (lock, at) => lock.pos + lock.rate * (at - lock.at);
function updateLocks() {
  const now = Date.now();
  for (const name of Object.keys(locks)) if (!clocks[name]?.playing) delete locks[name];
  for (const [name, track] of Object.entries(state?.decks || {})) if (track?.bpm > 0 && clocks[name]?.playing) updateLock(name, track, clocks[name], now);
}
function updateLock(name, track, c, now) {
  const grid = gridFor(track);
  if (grid.beats === null) return;
  let lock = locks[name];
  if (lock && lock.title !== track.title) lock = null;
  // A tempo change keeps the phase: re-anchor at the old rate, continue at the new one.
  if (lock && lock.rate !== c.rate) { lock.pos = lockPosition(lock, now); lock.at = now; lock.rate = c.rate; }
  // Rekordbox's label keeps a fixed relation to its own audio (measured stable to a few ms, nudges
  // included), so it pins the beat phase to within the label clock's error. The kicks refine the
  // phase only inside that window: some sections put their strongest bass hits ~50 ms off the beat,
  // and those must not drag the lock with them.
  const label = at => c.offset - labelLeadMs() + c.rate * at, gate = labelLead.value === null ? 22 : 18;
  if (lock) {
    // Outside the window means a cue, loop or jump the lock missed; right after the label clock saw one, act fast.
    if (Math.abs(lockPosition(lock, now) - label(now)) > gate + 10) { lock.disagree ??= now; if (now - lock.disagree > (c.since > lock.since ? 100 : 1000)) lock = null; }
    else lock.disagree = null;
  }
  locks[name] = lock ?? undefined;
  // Kick phases relative to one fixed line (the label clock as it stands now), weighted by recency.
  const from = Math.max(c.since, lock?.since ?? -Infinity, now - 4000), errors = [];
  for (const onset of audio.onsets) {
    if (onset.at < from || onset.at > now) continue;
    const x = label(onset.at);
    errors.push({ e: nearestBeat(grid, track, x) - x, w: onset.strength * onset.strength * Math.exp(-(now - onset.at) / 1500) }); // squared: kicks outweigh percussion
  }
  if (errors.length < 3) return;
  const current = lock ? lockPosition(lock, now) - label(now) : 0, prior = lock ? 10 : 15;
  let best = current, top = -1;
  for (let e = -gate; e <= gate; e += .5) {
    let value = 0; for (const item of errors) value += item.w * Math.exp(-((item.e - e) ** 2) / 72); // 6 ms kernel
    value *= Math.exp(-((e - current) ** 2) / (2 * prior * prior));
    if (value > top) { top = value; best = e; }
  }
  for (let k = 0; k < 4; k++) { let sw = 0, se = 0; for (const item of errors) { const g = item.w * Math.exp(-((item.e - best) ** 2) / 72); sw += g; se += g * item.e; } if (sw > 0) best = Math.max(-gate, Math.min(gate, se / sw)); }
  let near = 0, total = 0, count = 0;
  for (const item of errors) { total += item.w; if (Math.abs(item.e - best) <= 12) { near += item.w; count++; } }
  const confidence = total ? near / total : 0;
  if (lock) lock.confidence = confidence;
  // Few kicks near the beat (a breakdown, or a section of off-beat bass), or a cluster pressing
  // against the window's edge (it sits outside): hold the current phase.
  if (count < (lock ? 3 : 4) || confidence < (lock ? .15 : .25) || Math.abs(best) > gate - 4) return;
  const target = label(now) + best;
  if (!lock) locks[name] = lock = { at: now, pos: target, rate: c.rate, title: track.title, since: c.since, confidence, disagree: null };
  else { lock.pos = lockPosition(lock, now) + (target - lockPosition(lock, now)) * .6; lock.at = now; }
  // Learn the label's leftover lead once both clocks have settled.
  if (confidence >= .45 && c.ticked && now - c.since > 2000) {
    const sample = c.offset + c.rate * now - lockPosition(lock, now) - labelLeadModelMs();
    if (Math.abs(sample) <= 60) {
      labelLead.value = (labelLead.value ?? 0) + (sample - (labelLead.value ?? 0)) * .03; // slow: no one section can move it far
      if (labelLead.saved === null || (Math.abs(labelLead.value - labelLead.saved) > 2 && now - labelLead.savedAt > 5000)) { labelLead.saved = labelLead.value; labelLead.savedAt = now; try { localStorage.setItem('geist-label-lead-residual', labelLead.value.toFixed(1)); } catch {} }
    }
  }
}
function onAudio(message) {
  if (message.output) audio.output = message.output; // keep the last known device if one report lacks it
  if (message.tap) audio.tap = message.tap;
  if ('calibration' in message) audio.calibration = message.calibration;
  if ('output' in message || message.tap) audio.at = Date.now();
  if (!message.onsets?.length) return;
  for (const [at, strength] of message.onsets) if (Number.isFinite(at) && strength > 0) audio.onsets.push({ at, strength: Math.min(3, strength) });
  audio.onsets.sort((a, b) => a.at - b.at); // reports can arrive out of order
  const cut = Date.now() - 8000; while (audio.onsets.length && audio.onsets[0].at < cut) audio.onsets.shift();
  updateLocks();
}
// Track position heard at wall time `at`.
function deckTime(name, track, at = Date.now()) {
  const c = clocks[name];
  if (!c?.playing) return track.positionMs;
  const lock = locks[name], entered = at - outputLatencyMs();
  return lock ? lockPosition(lock, entered) : c.offset - labelLeadMs() + c.rate * entered;
}
// Wall time at which the frame being drawn now reaches the screen. Chrome shows a frame about two
// refreshes after its animation callback; aiming at the middle of that refresh rounds each flash
// edge to the nearest frame instead of always the next one.
let frameMs = 1000 / 60, lastFrame = 0;
function countFrame(ts) { if (lastFrame && ts - lastFrame < 100) frameMs += (ts - lastFrame - frameMs) * .05; lastFrame = ts; }
function frameAt(ts = performance.now()) { return Date.now() + (ts - performance.now()) + 2.5 * frameMs; }
// Beat-grid time for visual effects: what will be heard when this frame is seen, plus the manual nudge.
function beatTime(name, track, at = frameAt()) { return deckTime(name, track, at) - strobe.offsetMs * (track.tempo || 1); }
function syncNote(name) {
  if (!audio.at) return 'Audio helper not running, so speaker latency is not compensated. Start it with npm run bridge.';
  const out = audio.output, device = out ? `${out.device}: ${Math.round(outputLatencyMs())} ms speaker latency compensated` : 'Rekordbox output device not found';
  if (Date.now() - audio.at > 4000) return `Audio helper stopped; using the last reading (${device}). Beat phase from Rekordbox's time display.`;
  const lock = locks[name], fallback = `beat phase from Rekordbox's time display${labelLead.saved !== null ? ' with the offset learned from its audio' : ''}`;
  if (lock) return `Locked to the kicks in Rekordbox's audio (${device}).`;
  if (audio.tap?.state !== 'running') return `${device}. Audio lock unavailable${audio.tap?.detail ? ` (${audio.tap.detail})` : ''}; ${fallback}.`;
  // Kicks are only used once the helper has measured how late its tap hears this device.
  if (audio.calibration?.state === 'failed') return `${device}. Audio lock unavailable (${audio.calibration.detail}); ${fallback}.`;
  if (audio.calibration?.state !== 'done') return `${device}. Measuring the audio tap's delay for this device; meanwhile ${fallback}.`;
  if (audio.tap.silentMs > 3000 && clocks[name]?.playing) return `${device}. No audio reaches the beat detector: allow Geist Audio under Privacy & Security → Screen & System Audio Recording, then restart npm run bridge. Meanwhile ${fallback}.`;
  return `${device}. Finding the kicks in Rekordbox's audio; meanwhile ${fallback}.`;
}

const grids = new Map();
function baseBpm(track) { return track.tempo ? Math.round(track.bpm / track.tempo * 100) / 100 : track.bpm; }
function gridFor(track) {
  const key = `${track.artist}\u0000${track.title}`;
  let grid = grids.get(key);
  const stale = grid && (Math.abs(grid.durationMs - track.durationMs) > 1500 || (grid.beats?.length === 0 && Date.now() - grid.fetchedAt > 20000));
  // A track analysed without phrase analysis can be analysed again while it is loaded: ask again
  // in the background, keeping the current grid until the answer arrives.
  const recheck = grid && !stale && grid.beats?.length && !grid.sections?.length && !grid.loading && Date.now() - grid.fetchedAt > 20000;
  if (!grid || stale) { grid = { durationMs: track.durationMs, fetchedAt: Date.now(), beats: null }; grids.set(key, grid); }
  if (grid.beats === null && !grid.loading || recheck) {
    const target = grid;
    target.loading = true;
    fetch(`/api/beatgrid?${new URLSearchParams({ title: track.title, durationMs: track.durationMs, bpm: baseBpm(track) })}`)
      .then(response => response.ok ? response.json() : Promise.reject(new Error(`beatgrid ${response.status}`)))
      .then(data => { let bar = -1; target.beats = (data.beats || []).map(({ beat, at }) => { if (beat === 1) bar++; return { beat, at, bar }; }); target.sections = phraseSections(data.phrases || []); target.estimated = phraseSections(data.estimatedPhrases || []); target.energy = data.energy || null; })
      .catch(() => { target.beats ??= []; })
      .finally(() => { target.loading = false; target.fetchedAt = Date.now(); });
  }
  return grid;
}
function lastBeat(beats, t) { let lo = 0, hi = beats.length - 1; if (t < beats[0].at) return -1; while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (beats[mid].at <= t) lo = mid; else hi = mid - 1; } return lo; }
function flashAt(beats, t, bpm) {
  const d = strobe.division;
  if (!beats?.length || t < beats[0].at) { const period = 60000 / bpm / d; const phase = ((t % period) + period) % period; return phase < period * strobe.duty; }
  const i = lastBeat(beats, t), beat = beats[i];
  const length = beats[i + 1] ? beats[i + 1].at - beat.at : (i ? beat.at - beats[i - 1].at : 60000 / bpm);
  if (d >= 1) { const step = length / d; return (t - beat.at) % step < step * strobe.duty; }
  const every = Math.round(1 / d);
  const qualifies = b => every === 2 ? b.beat % 2 === 1 : every === 4 ? b.beat === 1 : b.beat === 1 && b.bar % 2 === 0;
  let j = i; while (j >= 0 && i - j < every && !qualifies(beats[j])) j--;
  return j >= 0 && i - j < every && t - beats[j].at < length * every * strobe.duty;
}
// Dynamic strobe: follows the song's phrases (Rekordbox's phrase analysis, or phrases estimated from
// its 3-band waveform) and what each beat actually holds. It flashes on every beat that has sound;
// quiet parts flash softly so the drop lands brighter: build-ups speed up and black out on their last
// beat, the drop opens with a long blinding hit that fades, each 8 bars of a drop hit again after a
// short roll, and beats with no sound stay dark.
function phraseSections(phrases) {
  const sections = [];
  for (const phrase of phrases) {
    const last = sections.at(-1), fills = phrase.fill != null ? [[phrase.fill, phrase.end]] : [];
    if (last && last.role === phrase.role && last.end === phrase.start) { last.end = phrase.end; last.fills.push(...fills); }
    else sections.push({ start: phrase.start, end: phrase.end, role: phrase.role, fills });
  }
  sections.forEach((section, i) => { section.next = sections[i + 1]?.role; });
  return sections;
}
function availablePhraseSections(grid) { return grid.sections?.length ? grid.sections : grid.estimated?.length ? grid.estimated : null; }
// How this beat flashes: division (flashes per beat, 0 for dark), level, length multiplier, hard
// (full white with inverted lyrics) and decay (ms of fade after the flash).
function dynamicPlan(grid, sections, i, beat) {
  const e = grid.energy, known = e && i >= 0 && i < e.kick.length;
  const kick = known ? e.kick[i] : 1, loud = known ? (e.low[i] + e.mid[i] + e.high[i]) / 3 : 1;
  const silent = loud < .12, kicks = kick >= .3, down = beat.beat === 1;
  const section = sections?.find(item => i >= item.start && i < item.end);
  if (!section) {
    // Without phrases, a steady beat: no made-up builds or drops.
    if (silent) return { division: 0, label: 'Steady beat: silence' };
    return { division: 1, level: down ? .8 : .55, length: down ? 1.4 : 1, label: 'Steady beat' };
  }
  const pos = i - section.start, left = section.end - i, fill = section.fills?.find(([from, to]) => i >= from && i < to);
  if (section.next === 'drop' && section.role !== 'drop' && left === 1) return { division: 0, label: 'Blackout before the drop' };
  if (section.role === 'drop') {
    if (pos === 0) return { division: 1, level: 1, length: 4, hard: true, decay: 380, label: 'Drop!' };
    if (silent) return { division: 0, label: 'Drop: gap' };
    if (pos < 4) return { division: 1, level: 1, length: 2, hard: true, decay: 120, label: 'Drop' };
    if (pos % 32 === 0) return { division: 1, level: 1, length: 3, hard: true, decay: 260, label: 'Drop: new phrase' };
    // Roll into each new 8-bar phrase of the drop, or through its fill-in.
    if ((pos % 32 >= 30 && left > 2) || fill) return { division: 2, level: 1, length: 1, hard: true, label: 'Drop: roll' };
    if (down) return { division: 1, level: 1, length: pos % 16 === 0 ? 2.4 : 1.6, hard: true, decay: pos % 16 === 0 ? 160 : 90, label: 'Drop' };
    if (known && kick < .15 && e.low[i] < .35) return { division: 1, level: .35, length: 1, label: 'Drop: no kick' };
    return { division: 1, level: .75 + .25 * Math.min(1, kick), length: 1, label: 'Drop' };
  }
  if (section.role === 'build' || fill) {
    if (silent) return { division: 0, label: 'Build-up: silence' };
    // Every beat, then doubles in speed as the drop nears; brightens all the way.
    const from = section.role === 'build' ? section.start : fill[0], level = .3 + .7 * (i - from + 1) / Math.max(1, section.end - from);
    if (left <= 4) return { division: 4, level, length: 1, label: 'Build-up' };
    if (left <= 8) return { division: 2, level, length: 1, label: 'Build-up' };
    return { division: 1, level, length: 1, label: 'Build-up' };
  }
  const name = { break: 'Breakdown', verse: 'Verse', outro: 'Outro' }[section.role] || 'Intro';
  if (silent) return { division: 0, label: `${name}: silence` };
  // Every beat, softly: breakdowns softest, verses brightest; beats with a kick and downbeats brighter.
  // Stays below .5 even at full intensity, so quiet sections never invert the lyrics like a hard hit.
  const base = section.role === 'verse' ? .4 : section.role === 'break' ? .2 : .28;
  return { division: 1, level: (kicks ? base : base * .6) + (down ? .08 : 0), length: 1, label: name };
}
function dynamicFlash(grid, t, bpm) {
  const period = 60000 / bpm, beats = grid.beats, sections = beats?.length ? availablePhraseSections(grid) : null;
  let i, beat, length;
  if (beats?.length && t >= beats[0].at) { i = lastBeat(beats, t); beat = beats[i]; length = beats[i + 1] ? beats[i + 1].at - beat.at : period; }
  else { i = Math.floor(t / period); beat = { at: i * period, beat: ((i % 4) + 4) % 4 + 1, bar: Math.floor(i / 4) }; length = period; i = -1; }
  const plan = dynamicPlan(grid, sections, i, beat);
  if (!plan.division) return { level: 0, plan };
  // Keep each flash short in absolute time so long hits still read as a strobe.
  const step = length / plan.division, since = (t - beat.at) % step;
  const on = Math.min(step * Math.min(.5, strobe.duty * plan.length), plan.hard ? 110 : 75), peak = plan.hard ? 1 : plan.level * strobe.intensity;
  if (since < on) return { level: peak, plan };
  // Hits fade out like a blinder, and still leave a dark gap before the next flash.
  if (plan.decay && since < step * .75) { const level = peak * Math.exp(-(since - on) / plan.decay); if (level >= .08) return { level, plan }; }
  return { level: 0, plan };
}
function phraseSource(grid) {
  if (grid.sections?.length) return '';
  if (grid.estimated?.length) return ' (phrases estimated from the waveform: no Rekordbox phrase analysis for this track)';
  return grid.beats?.length ? ' (no Rekordbox phrase analysis or waveform for this track)' : '';
}
let strobeLevel = '', strobeHard = false;
const strobeNote = document.querySelector('#strobe-note');
const strobePalettes = { rainbow: ['#ff2a2a', '#ff8a00', '#ffe600', '#2bff4f', '#00d5ff', '#3d5cff', '#c13dff'], rgb: ['#ff1f1f', '#1fff3a', '#2a4bff'], neon: ['#ff2fd2', '#00f0ff', '#b6ff00', '#9d4dff'] };
const strobeColorChoice = document.querySelector('#strobe-color');
let strobeFlashes = 0, strobeWasOn = false;
function setStrobeColor(value) { if (![...strobeColorChoice.options].some(option => option.value === value)) value = 'white'; strobeColorChoice.value = value; strobeFlashes = 0; document.body.style.setProperty('--strobe-color', value === 'theme' ? 'var(--accent)' : '#fff'); try { localStorage.setItem('geist-strobe-color', value); } catch {} }
// Each new flash advances the colour, so the colour never changes faster than the strobe itself.
function nextStrobeColor() {
  const mode = strobeColorChoice.value, palette = strobePalettes[mode];
  if (palette) return palette[strobeFlashes++ % palette.length];
  if (mode === 'random') { strobeFlashes = (strobeFlashes + 90 + Math.floor(Math.random() * 180)) % 360; return `hsl(${strobeFlashes} 100% 55%)`; }
  return null;
}
strobeColorChoice.addEventListener('change', () => setStrobeColor(strobeColorChoice.value));
try { setStrobeColor(localStorage.getItem('geist-strobe-color') || 'white'); } catch { setStrobeColor('white'); }
const syncStatus = document.querySelector('#sync-status');
function updateStrobe(ts) {
  countFrame(ts);
  const name = state?.activeDeck, track = state?.decks?.[name];
  const fresh = state && Date.now() - state.updatedAt <= 3000;
  let flash = false, note = 'Intense flashing. Waiting for a playing deck.';
  if (document.body.dataset.effects === 'strobe' && fresh && track?.playing && track.bpm > 0 && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
    const grid = gridFor(track);
    const t = beatTime(name, track, frameAt(ts));
    let division = strobe.division, level = strobe.intensity, phase = '';
    if (division === 'dynamic') { const result = dynamicFlash(grid, t, baseBpm(track)); flash = result.level > 0; level = result.level; division = result.plan.division; phase = ` ${result.plan.label}${phraseSource(grid)}.`; }
    else flash = flashAt(grid.beats, t, baseBpm(track));
    const perSecond = track.bpm / 60 * division;
    const source = grid.beats === null ? 'Finding beat grid…' : grid.beats.length ? 'Rekordbox beat grid.' : `No analysed beat grid found; beats spaced from BPM${locks[name] ? '' : ' with estimated phase'}.`;
    note = `${source}${phase} ${syncNote(name)} ${perSecond.toFixed(1)} flashes per second.${perSecond > 3 ? ' Above 3 per second can trigger photosensitive seizures.' : ''}`;
    const value = String(Math.round(level * 100) / 100);
    if (value !== strobeLevel) { strobeLevel = value; document.body.style.setProperty('--strobe-intensity', value); }
    strobeHard = flash && level >= .5;
  }
  if (strobeNote.textContent !== note) strobeNote.textContent = note;
  if (!el.settings.hidden) { const sync = syncNote(name); if (syncStatus.textContent !== sync) syncStatus.textContent = sync; }
  if (flash && !strobeWasOn) { const color = nextStrobeColor(); if (color) document.body.style.setProperty('--strobe-color', color); }
  strobeWasOn = flash;
  document.body.classList.toggle('strobe-flash', flash);
  document.body.classList.toggle('strobe-invert', flash && strobeHard);
  requestAnimationFrame(updateStrobe);
}
requestAnimationFrame(updateStrobe);
async function fullscreen() { try { if (document.fullscreenElement) await document.exitFullscreen(); else await document.documentElement.requestFullscreen(); } catch {} }
document.querySelector('#fullscreen').addEventListener('click', fullscreen);
document.addEventListener('keydown', e => { if (e.key === 'Escape' && !el.settings.hidden) settings(false); if (e.key.toLowerCase() === 'f' && !e.metaKey && !e.ctrlKey && !e.altKey) fullscreen(); });
window.addEventListener('resize', () => { centerLine(); });
const stripSlider = document.querySelector('#strip-count'), stripValue = document.querySelector('#strip-count-value');
function setStripCount(value) { stripCount = Math.max(1, Math.min(20, Math.round(Number(value)) || 6)); stripSlider.value = stripCount; stripValue.textContent = stripCount; el.lyrics.querySelector('.word-before')?.removeAttribute('data-key'); try { localStorage.setItem('geist-strip-count', stripCount); } catch {} }
stripSlider.addEventListener('input', () => setStripCount(stripSlider.value));
document.querySelector('#strip-count-reset').addEventListener('click', () => setStripCount(6));
try { setStripCount(localStorage.getItem('geist-strip-count') || 6); } catch { setStripCount(6); }
const phraseSlider = document.querySelector('#phrase-count'), phraseValue = document.querySelector('#phrase-count-value');
function setPhraseCount(value) { phraseCount = Math.max(2, Math.min(6, Math.round(Number(value)) || 3)); phraseSlider.value = phraseCount; phraseValue.textContent = phraseCount; el.lyrics.querySelector('.word-before')?.removeAttribute('data-key'); try { localStorage.setItem('geist-phrase-count', phraseCount); } catch {} }
phraseSlider.addEventListener('input', () => setPhraseCount(phraseSlider.value));
document.querySelector('#phrase-count-reset').addEventListener('click', () => setPhraseCount(3));
try { setPhraseCount(localStorage.getItem('geist-phrase-count') || 3); } catch { setPhraseCount(3); }
// After collapsing a section from its pinned header, keep that header in view instead of leaving the panel scrolled past it.
// Only one section opens at a time (shared details name). Keep the header you acted on in view.
for (const section of document.querySelectorAll('.settings-section')) section.addEventListener('toggle', () => {
  if (section.open) section.querySelector('summary').scrollIntoView({ block: 'nearest' });
  else if (!document.querySelector('.settings-section[open]')) section.scrollIntoView({ block: 'nearest' });
});
// Section headers pin just below the panel's own pinned heading.
const panelHeading = document.querySelector('.panel-heading');
new ResizeObserver(() => el.settings.style.setProperty('--panel-head', `${panelHeading.offsetHeight}px`)).observe(panelHeading);
const tranceSlider = document.querySelector('#trance-speed'), tranceValue = document.querySelector('#trance-speed-value');
function setTranceSpeed(value) { const speed = Math.max(25, Math.min(300, Number(value) || 100)); tranceSlider.value = speed; tranceValue.textContent = `${speed}%`; document.body.style.setProperty('--trance-speed', speed / 100); try { localStorage.setItem('geist-trance-speed', speed); } catch {} }
tranceSlider.addEventListener('input', () => setTranceSpeed(tranceSlider.value));
document.querySelector('#trance-speed-reset').addEventListener('click', () => setTranceSpeed(100));
try { setTranceSpeed(localStorage.getItem('geist-trance-speed') || 100); } catch { setTranceSpeed(100); }
// Moving parts of some hypnotic backgrounds, animated by transform only so they never repaint.
{ const layers = document.createElement('div'); layers.className = 'trance-layers'; layers.setAttribute('aria-hidden', 'true'); layers.innerHTML = '<i></i><i></i><i></i><i></i>'; document.querySelector('#stage').prepend(layers); }
const tranceChoice = document.querySelector('#trance-choice');
function setTrance(value) { if (![...tranceChoice.options].some(option => option.value === value)) value = 'off'; tranceChoice.value = value; if (value === 'off') delete document.body.dataset.trance; else document.body.dataset.trance = value; document.querySelector('#trance-settings').hidden = value === 'off'; try { localStorage.setItem('geist-trance', value); } catch {} }
tranceChoice.addEventListener('change', () => setTrance(tranceChoice.value));
try { setTrance(localStorage.getItem('geist-trance') || 'off'); } catch { setTrance('off'); }
const stripUnderline = document.querySelector('#strip-underline');
function setStripUnderline(value) { if (value !== 'off') value = 'on'; stripUnderline.value = value; document.body.dataset.stripUnderline = value; try { localStorage.setItem('geist-strip-underline', value); } catch {} }
stripUnderline.addEventListener('change', () => setStripUnderline(stripUnderline.value));
try { setStripUnderline(localStorage.getItem('geist-strip-underline') || 'on'); } catch { setStripUnderline('on'); }
