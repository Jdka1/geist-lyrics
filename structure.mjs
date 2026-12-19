// Song energy and structure from Rekordbox's 3-band waveform, for the dynamic strobe.
// ANLZ .2EX PWV7 holds 150 entries a second of the recording, three bytes each: the mid, high
// and low band levels. From it this module measures each beat's kick and band energy, and for
// tracks without Rekordbox phrase analysis estimates phrases: runs of steady energy on bar lines,
// labelled drop (kick and bass present), build (the quieter run into a drop), break, intro and
// outro. The phrases are estimates and the display labels them as such.

const RATE = 150 / 1000; // waveform entries per millisecond
const MID = 0, HIGH = 1, LOW = 2;

export function parseThreeBand(section, headerLength) {
  if (section.length < headerLength || headerLength < 24 || section.readUInt32BE(12) !== 3) return null;
  return section.subarray(headerLength);
}

function percentile(values, p) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  return sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] : 0;
}

// Per beat, scaled so the track's loud beats are near 1:
// kick: how sharply the low band hits at the beat and falls away after it;
// low, mid, high: mean band levels over the beat.
export function beatEnergy(wave, beats) {
  const n = Math.floor(wave.length / 3), lane = (k, x) => (x >= 0 && x < n ? wave[x * 3 + k] : 0);
  const raw = { kick: [], low: [], mid: [], high: [] };
  beats.forEach((beat, i) => {
    const next = beats[i + 1]?.at ?? beat.at + (i ? beat.at - beats[i - 1].at : 500);
    const a = Math.round(beat.at * RATE), b = Math.max(a + 2, Math.round(next * RATE)), len = b - a;
    let low = 0, mid = 0, high = 0;
    for (let x = a; x < b; x++) { low += lane(LOW, x); mid += lane(MID, x); high += lane(HIGH, x); }
    const hit = a + Math.ceil(len * .15);
    let peak = 0, dip = Infinity;
    for (let x = a - 1; x <= hit; x++) peak = Math.max(peak, lane(LOW, x));
    for (let x = hit; x < a + Math.ceil(len * .45); x++) dip = Math.min(dip, lane(LOW, x));
    raw.kick.push(Math.max(0, peak - dip)); raw.low.push(low / len); raw.mid.push(mid / len); raw.high.push(high / len);
  });
  const energy = {};
  for (const [key, values] of Object.entries(raw)) {
    const top = Math.max(1, percentile(values, .95));
    energy[key] = values.map(value => Math.round(Math.min(1, value / top) * 100) / 100);
  }
  return energy;
}

// Splits the track into phrases of steady energy. Bars are counted from the grid's first downbeat;
// a dynamic program picks boundaries that keep each phrase's energy even, preferring phrases of
// 4, 8 or 16 bars measured from the previous boundary (not from the start of the track).
// Tuned against the tracks that have Rekordbox phrase analysis: about 6 in 10 of its drops start on
// the same beat here, and about 7 in 10 within two bars.
export function estimateSections(energy, beats, { split = .5, full = .8, mix = [.3, .2, .4, .1], weights: w = [1, 1, 1, 1] } = {}) {
  const first = beats.findIndex(beat => beat.beat === 1);
  if (first < 0) return [];
  const keys = ['kick', 'low', 'mid', 'high'], weights = Object.fromEntries(keys.map((key, k) => [key, w[k]]));
  const bars = [];
  for (let s = first; s + 4 <= beats.length; s += 4) {
    const bar = { start: s };
    for (const key of keys) { let sum = 0; for (let k = 0; k < 4; k++) sum += energy[key][s + k]; bar[key] = sum / 4; }
    bars.push(bar);
  }
  const count = bars.length;
  if (count < 8) return [];
  // Prefix sums give each candidate phrase's spread in constant time.
  const sum = [new Array(keys.length).fill(0)], squares = [new Array(keys.length).fill(0)];
  bars.forEach((bar, i) => { sum.push(keys.map((key, k) => sum[i][k] + bar[key])); squares.push(keys.map((key, k) => squares[i][k] + bar[key] ** 2)); });
  const spread = (a, b) => keys.reduce((total, key, k) => { const s = sum[b][k] - sum[a][k], q = squares[b][k] - squares[a][k]; return total + weights[key] * (q - s * s / (b - a)); }, 0);
  // Every phrase costs `split`; odd lengths and single bars cost more.
  const lengthCost = len => (len % 4 === 0 ? 0 : len % 2 === 0 ? .35 : .9) * split + (len < 2 ? split : 0);
  const best = [0], from = [0];
  for (let b = 1; b <= count; b++) {
    best[b] = Infinity;
    for (let a = Math.max(0, b - 32); a < b; a++) {
      const cost = best[a] + spread(a, b) + split + lengthCost(b - a);
      if (cost < best[b]) { best[b] = cost; from[b] = a; }
    }
  }
  const cuts = [];
  for (let b = count; b > 0; b = from[b]) cuts.unshift(from[b]);
  const phrases = cuts.map((a, i) => {
    const b = cuts[i + 1] ?? count;
    return { a, b, level: keys.reduce((total, key, k) => total + mix[k] * (sum[b][k] - sum[a][k]) / (b - a), 0) };
  });
  const top = percentile(bars.map(bar => keys.reduce((total, key, k) => total + mix[k] * bar[key], 0)), .9);
  phrases.forEach(phrase => { phrase.full = phrase.level >= Math.max(.35, top * full); });
  const firstFull = phrases.findIndex(phrase => phrase.full), lastFull = phrases.findLastIndex(phrase => phrase.full);
  const sections = [];
  phrases.forEach((phrase, i) => {
    const start = i ? bars[phrase.a].start : 0, end = phrase.b < count ? bars[phrase.b].start : beats.length;
    const role = phrase.full ? 'drop' : firstFull < 0 || i < firstFull ? 'intro' : i > lastFull ? 'outro' : 'break';
    // The quiet run into a drop is its build-up: at most its last 8 bars.
    if (!phrase.full && phrases[i + 1]?.full) {
      const buildStart = Math.max(start, end - 32);
      if (buildStart > start) sections.push({ start, end: buildStart, role });
      sections.push({ start: buildStart, end, role: 'build' });
      return;
    }
    sections.push({ start, end, role });
  });
  return sections;
}
