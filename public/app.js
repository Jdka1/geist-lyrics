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

function update(next) { state = next; feedClocks(next); for (const track of Object.values(next.decks || {})) if (track?.title) ensureLyrics(track); const track = activeTrack(); setStatus(track ? (track.playing ? '' : 'Paused') : 'Waiting for deck', track ? 'live' : 'warn'); if (!track) { if (el.lyrics.dataset.empty) return; el.lyrics.dataset.empty = '1'; currentLyrics = undefined; displayedLyrics = undefined; el.track.textContent = 'Awaiting Rekordbox…'; el.lyrics.innerHTML = '<p class="notice">Waiting for a track in Rekordbox.</p>'; } else { delete el.lyrics.dataset.empty; render(); } }
// Deck state arrives ~30 times a second; only touch the DOM when the status changes.
function setStatus(text, kind) { if (el.status.textContent !== text) el.status.textContent = text; if (el.status.className !== `status ${kind}`) el.status.className = `status ${kind}`; }
const events = new EventSource('/events'); events.addEventListener('state', e => update(JSON.parse(e.data))); events.onerror = () => setStatus('Reconnecting', 'warn');
setInterval(() => { if (!state) return; if (Date.now() - state.updatedAt > 3000) { setStatus('Waiting for Rekordbox', 'warn'); return; } render(); }, 180);
function settings(open) { el.settings.hidden = !open; el.toggle.setAttribute('aria-expanded', String(open)); if (open) document.querySelector('#density-choice').focus(); else el.toggle.focus(); }
el.toggle.addEventListener('click', () => settings(el.settings.hidden)); document.querySelector('#settings-close').addEventListener('click', () => settings(false));
document.addEventListener('pointerdown', e => { if (!el.settings.hidden && !el.settings.contains(e.target) && !el.toggle.contains(e.target)) settings(false); });
const choices = [...document.querySelectorAll('.theme-option')];
function setTheme(theme) { if (!choices.some(button => button.dataset.choice === theme)) theme = 'geist'; document.body.dataset.theme = theme; choices.forEach(button => button.setAttribute('aria-pressed', String(button.dataset.choice === theme))); try { localStorage.setItem('geist-theme', theme); } catch {} requestAnimationFrame(centerLine); }
choices.forEach(button => button.addEventListener('click', () => setTheme(button.dataset.choice)));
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

// Strobe: follows Rekordbox's analysed beat grid on a smoothed deck clock.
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
strobeSetting('strobe-offset', 'offsetMs', { parse: clampNumber(-300, 300), format: value => `${value > 0 ? '+' : ''}${value} ms`, store: 'geist-strobe-offset', fallback: 0 });

// Rekordbox shows elapsed time in 0.1 s steps. Each sample bounds the deck's
// true position; intersecting those bounds over time converges on a clock
// accurate to a few milliseconds instead of jumping by up to 100 ms.
const clocks = {};
function feedClocks(next) {
  const at = next.sampledAt || next.updatedAt;
  for (const [name, track] of Object.entries(next.decks || {})) {
    if (!track) { delete clocks[name]; continue; }
    const rate = track.tempo || 1, c = clocks[name];
    const lo = track.positionMs - at * rate - 8, hi = track.positionMs + 100 - at * rate + 8;
    if (!track.playing || !c || c.rate !== rate || c.title !== track.title || lo > c.hi + 150 || hi < c.lo - 150) { clocks[name] = { lo, hi, rate, title: track.title, playing: track.playing }; continue; }
    if (lo > c.hi) { c.lo = lo; c.hi = lo + 2; } else if (hi < c.lo) { c.hi = hi; c.lo = hi - 2; } else { c.lo = Math.max(c.lo, lo); c.hi = Math.min(c.hi, hi); }
  }
}
function deckTime(name, track) { const c = clocks[name]; return c?.playing ? (c.lo + c.hi) / 2 + Date.now() * c.rate : track.positionMs; }

const grids = new Map();
function baseBpm(track) { return track.tempo ? Math.round(track.bpm / track.tempo * 100) / 100 : track.bpm; }
function gridFor(track) {
  const key = `${track.artist}\u0000${track.title}`;
  let grid = grids.get(key);
  const stale = grid && (Math.abs(grid.durationMs - track.durationMs) > 1500 || (grid.beats?.length === 0 && Date.now() - grid.fetchedAt > 20000));
  if (!grid || stale) {
    grid = { durationMs: track.durationMs, fetchedAt: Date.now(), beats: null };
    grids.set(key, grid);
    fetch(`/api/beatgrid?${new URLSearchParams({ title: track.title, durationMs: track.durationMs, bpm: baseBpm(track) })}`)
      .then(response => response.ok ? response.json() : { beats: [] })
      .then(data => { let bar = -1; grid.beats = (data.beats || []).map(({ beat, at }) => { if (beat === 1) bar++; return { beat, at, bar }; }); grid.sections = phraseSections(data.phrases || []); grid.fetchedAt = Date.now(); })
      .catch(() => { grid.beats = []; grid.fetchedAt = Date.now(); });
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
// Dynamic strobe: reacts to Rekordbox's phrase analysis. Build-ups speed up,
// the beat before a drop goes dark, and the drop lands with long, full-strength hits.
// Without phrase data it follows an 8-bar pattern instead.
function phraseSections(phrases) {
  const sections = [];
  for (const phrase of phrases) {
    const last = sections.at(-1);
    if (last && last.role === phrase.role && last.end === phrase.start) { last.end = phrase.end; last.fill = phrase.fill ?? last.fill; }
    else sections.push({ ...phrase });
  }
  sections.forEach((section, i) => { section.next = sections[i + 1]?.role; });
  return sections;
}
// Returns how this beat should flash: division (flashes per beat, or every Nth beat below 1), level and length multiplier.
function dynamicPlan(sections, i, beat) {
  const section = sections?.find(item => i >= item.start && i < item.end);
  if (!section) {
    const inBar = (beat.bar % 8 + 8) % 8, last = inBar === 7;
    if (inBar === 0 && beat.beat === 1) return { division: 1, level: 1, length: 3, hard: true, label: '8-bar pattern: hit' };
    if (last && beat.beat === 4) return { division: 0, label: '8-bar pattern: blackout' };
    if (inBar >= 6) return { division: 2, level: .85, length: 1, label: '8-bar pattern: lift' };
    return { division: 1, level: .7, length: 1, label: '8-bar pattern' };
  }
  const pos = i - section.start, left = section.end - i, intoDrop = section.next === 'drop' && section.role !== 'drop';
  if (intoDrop && left === 1) return { division: 0, label: 'Blackout before the drop' };
  if (section.role === 'drop') {
    if (pos === 0) return { division: 1, level: 1, length: 4, hard: true, label: 'Drop!' };
    if (pos < 4) return { division: 1, level: 1, length: 2, hard: true, label: 'Drop' };
    if (pos % 32 === 0) return { division: 1, level: 1, length: 3, hard: true, label: 'Drop' };
    return { division: 1, level: beat.beat === 1 ? 1 : .8, length: beat.beat === 1 ? 1.6 : 1, label: 'Drop' };
  }
  if (section.role === 'build' || (section.fill != null && i >= section.fill)) {
    const division = left > 8 ? 1 : left > 4 ? 2 : 4;
    return { division, level: .45 + .55 * Math.min(1, pos / Math.max(1, section.end - section.start)), length: 1, label: 'Build-up' };
  }
  if (section.role === 'break') return { division: 1, level: .22, length: 1, label: 'Breakdown' };
  if (section.role === 'verse') return { division: 1, level: .45, length: 1, label: 'Verse' };
  return { division: 1, level: .32, length: 1, label: section.role === 'outro' ? 'Outro' : 'Intro' };
}
function dynamicFlash(grid, t, bpm) {
  const period = 60000 / bpm, beats = grid.beats;
  let i, beat, length;
  if (beats?.length && t >= beats[0].at) { i = lastBeat(beats, t); beat = beats[i]; length = beats[i + 1] ? beats[i + 1].at - beat.at : period; }
  else { i = Math.floor(t / period); beat = { at: i * period, beat: ((i % 4) + 4) % 4 + 1, bar: Math.floor(i / 4) }; length = period; }
  const plan = dynamicPlan(beats?.length ? grid.sections : null, i, beat), into = t - beat.at;
  if (!plan.division) return { level: 0, plan };
  // Keep each flash short in absolute time so long hits still read as a strobe.
  const maxOn = plan.hard ? 110 : 75, duty = Math.min(.5, strobe.duty * plan.length);
  let on;
  if (plan.division >= 1) { const step = length / plan.division; on = into % step < Math.min(step * duty, maxOn); }
  else { const every = Math.round(1 / plan.division); const section = grid.sections?.find(item => i >= item.start && i < item.end); on = (i - (section?.start ?? 0)) % every === 0 && into < Math.min(length * every * duty, maxOn); }
  return { level: on ? (plan.hard ? 1 : plan.level * strobe.intensity) : 0, plan };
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
function updateStrobe() {
  const name = state?.activeDeck, track = state?.decks?.[name];
  const fresh = state && Date.now() - state.updatedAt <= 3000;
  let flash = false, note = 'Intense flashing. Waiting for a playing deck.';
  if (document.body.dataset.effects === 'strobe' && fresh && track?.playing && track.bpm > 0 && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
    const grid = gridFor(track), rate = track.tempo || 1;
    const t = deckTime(name, track) - strobe.offsetMs * rate;
    let division = strobe.division, level = strobe.intensity, phase = '';
    if (division === 'dynamic') { const result = dynamicFlash(grid, t, baseBpm(track)); flash = result.level > 0; level = result.level; division = result.plan.division; phase = ` ${result.plan.label}${grid.sections?.length ? '' : ' (no Rekordbox phrase analysis)'}.`; }
    else flash = flashAt(grid.beats, t, baseBpm(track));
    const perSecond = track.bpm / 60 * division;
    const source = grid.beats === null ? 'Finding beat grid…' : grid.beats.length ? 'Synced to Rekordbox beat grid.' : 'No analysed beat grid found; timing estimated from BPM.';
    note = `${source}${phase} ${perSecond.toFixed(1)} flashes per second.${perSecond > 3 ? ' Above 3 per second can trigger photosensitive seizures.' : ''}`;
    const value = String(Math.round(level * 100) / 100);
    if (value !== strobeLevel) { strobeLevel = value; document.body.style.setProperty('--strobe-intensity', value); }
    strobeHard = flash && level >= .5;
  }
  if (strobeNote.textContent !== note) strobeNote.textContent = note;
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
