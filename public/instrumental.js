// Vocal gaps and drop animations.
// - body[data-silent="on"]: no one is singing (before the first line, a long gap
//   between lines, after the last line). Lyrics are off screen in every mode and
//   appear only as the singing starts; nothing is previewed early.
// - body[data-drop="on"]: the deck is in a drop phrase. pixel-wall.js
//   runs the drop animations, dimmed behind the lyrics while someone sings.
// - body[data-break="on"]: a drop with no lyric on screen (no one singing, or the
//   track has no lyrics). Full-strength animation.
// Intros, build-ups, breakdowns and outros get no animations. When Rekordbox has no phrase
// analysis, use the waveform estimates and label them in the settings.
// Uses app.js globals (state, el, currentLyrics, displayedLyrics, activeTrack,
// position, deckTime, gridFor, lastBeat).
(() => {
  const body = document.body, choice = document.querySelector('#break-choice'), note = document.querySelector('#break-note');
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const MIN_GAP_MS = 6000;   // a pause between lines this long counts as no one singing
  const LEAVE_MS = 1200;     // wait after the last sung word before clearing
  const LEAD_MS = 150;       // show a line this early so it has faded in when the singing starts

  // Without word end times, estimate how long a line is sung from its length.
  function lineEnd(lines, i, words) {
    const line = lines[i], next = lines[i + 1]?.at ?? Infinity;
    const sung = words.filter(word => word.at >= line.at && word.at < next);
    if (sung.length) { const last = sung[sung.length - 1]; return Math.min(next, last.end ?? last.at + 600); }
    const count = line.text.split(/\s+/).length;
    return Math.min(next, line.at + Math.min(7000, 900 + count * 380));
  }
  // True while no one sings. False when there is no timed lyric for this recording.
  function silent(track) {
    const lines = displayedLyrics?.lines;
    if (!lines?.length || !currentLyrics || Math.abs(currentLyrics.durationMs - (Number(track.durationMs) || 0)) > 200) return false;
    const t = position(track), words = displayedLyrics.words || [];
    if (t < lines[0].at - LEAD_MS) return true;
    const i = lines.findLastIndex(line => line.at <= t + LEAD_MS), end = lineEnd(lines, i, words), next = lines[i + 1]?.at ?? Infinity;
    return next - end >= MIN_GAP_MS && t > end + LEAVE_MS && t < next - LEAD_MS;
  }
  // Rekordbox phrase role at the deck position: 'drop', 'build', 'break', 'intro', 'outro', 'verse'; or why it is unknown.
  function phraseRole(track) {
    const grid = gridFor(track);
    if (grid.beats === null) return { missing: 'Finding Rekordbox phrase analysis…' };
    const sections = availablePhraseSections(grid);
    if (!grid.beats?.length || !sections) return { missing: 'No phrase analysis or waveform estimate for this track. Drop animations are off.' };
    const i = lastBeat(grid.beats, beatTime(state.activeDeck, track)); // the visual beat clock, so data-drop flips with pixel-wall.js's drop impact
    return { role: sections.find(section => i >= section.start && i < section.end)?.role || 'unanalysed part', estimated: sections === grid.estimated };
  }
  // A sung line or word is showing (not a notice such as "No time-synced lyrics").
  const lyricShowing = () => !!el.lyrics.querySelector('.line.current, .word-display .word-main')?.textContent.trim();
  function evaluate() {
    const track = activeTrack();
    if (!state || !track?.title) return { silent: false, drop: false, bare: false, text: '' };
    const quiet = silent(track), off = text => ({ silent: quiet, drop: false, bare: false, text });
    if (choice.value !== 'animate') return off('');
    if (reduced.matches) return off('Off: reduced motion is enabled on this device.');
    if (Date.now() - state.updatedAt > 3000 || !track.playing) return off('Waiting for a playing deck.');
    const phrase = phraseRole(track);
    if (phrase.missing) return off(phrase.missing);
    const source = phrase.estimated ? ' (waveform estimate)' : '';
    if (phrase.role !== 'drop') return off(`Now: ${phrase.role}. Animations wait for a drop.${source}`);
    if (quiet) return { silent: true, drop: true, bare: true, text: `Now: drop with no vocals. Full animation.${source}` };
    if (!lyricShowing()) return { silent: false, drop: true, bare: true, text: `Now: drop with no lyrics on screen. Full animation.${source}` };
    return { silent: false, drop: true, bare: false, text: `Now: drop. Animating behind the lyrics.${source}` };
  }
  const flag = (name, value) => { if (value) body.dataset[name] = 'on'; else delete body.dataset[name]; };
  let quiet = false, drop = false, brk = false, shown = null;
  function tick() {
    const result = evaluate();
    if (result.silent !== quiet) flag('silent', quiet = result.silent);
    if (result.drop !== drop) flag('drop', drop = result.drop);
    if (result.bare !== brk) flag('break', brk = result.bare);
    if (result.text !== shown) { shown = result.text; note.textContent = result.text; note.hidden = !result.text; }
    requestAnimationFrame(tick);
  }
  function setChoice(value) { if (!['animate', 'off'].includes(value)) value = 'animate'; choice.value = value; try { localStorage.setItem('geist-break', value); } catch {} }
  choice.addEventListener('change', () => setChoice(choice.value));
  try { setChoice(localStorage.getItem('geist-break') || 'animate'); } catch { setChoice('animate'); }
  requestAnimationFrame(tick);
})();
