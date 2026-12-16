// Places words inside published lyric lines using Rekordbox's vocal
// detection (ANLZ .2EX PVDI: one 0-4 vocal level per 2048 samples at
// 44.1 kHz, computed from the exact recording, including streamed tracks).
// It corrects line starts to vocal onsets and spreads each line's words over
// the frames where vocals are present instead of over the whole gap to the
// next line. It cannot hear individual words, so results remain estimates.
export const PVDI_RATE = 44100 / 2048;
// PVDI frame k describes vocals from about k * 46.4 ms - 21 ms on Rekordbox's
// deck clock (measured against Demucs vocal stems of 15 local tracks).
const LAG_MS = -21;
const PVDI_KEY = Buffer.from('1edd1e1902191b11192318192411fb111e2a15', 'hex');

// Flag bit 31 marks a payload XOR-masked with a fixed 19-byte key.
export function parseVocalActivity(section, headerLength) {
  if (section.length < 24 || headerLength < 24) return null;
  const masked = section.readUInt32BE(12) & 0x80000000;
  const levels = Uint8Array.from(section.subarray(headerLength));
  if (masked) for (let i = 0; i < levels.length; i++) levels[i] ^= PVDI_KEY[i % PVDI_KEY.length];
  return levels.every(level => level <= 4) ? levels : null;
}

const syllables = word => Math.max(1, (word.toLowerCase().normalize('NFKD').replace(/[^a-z]/g, '').match(/[aeiouy]+/g) || []).length);

function frames(activity, threshold, lagMs) {
  const frameMs = 1000 / PVDI_RATE;
  const voiced = Array.from(activity, level => level >= threshold);
  const frameAt = ms => Math.floor((ms - lagMs) / frameMs);
  const msAt = frame => frame * frameMs + lagMs;
  const isVoiced = ms => { const k = frameAt(ms); return k >= 0 && k < voiced.length && voiced[k]; };
  const share = (from, to) => { let on = 0, n = 0; for (let ms = from; ms < to; ms += frameMs) { n++; if (isVoiced(ms)) on++; } return n ? on / n : 0; };
  return { frameMs, voiced, frameAt, msAt, share };
}

// A constant offset between published timings and this recording: the shift
// that best puts phrase starts at vocal onsets. Returns 0 unless the vocals
// clearly support a shift.
export function vocalShift(starts, activity, { threshold = 3, lagMs = LAG_MS } = {}) {
  const { share } = frames(activity, threshold, lagMs);
  const score = s => starts.reduce((sum, at) => sum + share(at + s, at + s + 300) - share(at + s - 300, at + s), 0);
  let shift = 0, best = -Infinity;
  for (let s = -2000; s <= 2000; s += 25) {
    const value = score(s);
    if (value > best + 1e-9 || (Math.abs(value - best) < 1e-9 && Math.abs(s) < Math.abs(shift))) { best = value; shift = s; }
  }
  return best - score(0) < 0.05 * starts.length ? 0 : shift;
}

export function vocalGuidedWords(lines, activity, { threshold = 3, lagMs = LAG_MS, snapMs = 250, splitWords } = {}) {
  const { voiced, frameAt, msAt } = frames(activity, threshold, lagMs);
  const shift = vocalShift(lines.map(line => line.at), activity, { threshold, lagMs });

  const onsets = [];
  for (let k = 1; k < voiced.length; k++) if (voiced[k] && !voiced[k - 1]) onsets.push(msAt(k));
  const starts = lines.map(line => {
    const at = line.at + shift;
    let nearest = null;
    for (const onset of onsets) if (Math.abs(onset - at) <= snapMs && (nearest === null || Math.abs(onset - at) < Math.abs(nearest - at))) nearest = onset;
    return nearest ?? at;
  });
  for (let i = 1; i < starts.length; i++) if (starts[i] <= starts[i - 1]) starts[i] = Math.max(starts[i - 1] + 50, lines[i].at + shift);

  const words = [];
  lines.forEach((line, i) => {
    const texts = splitWords(line.text);
    if (!texts.length) return;
    const start = starts[i];
    const limit = starts[i + 1] ?? start + 6000;
    // Voiced frames inside the line; trailing silence before the next line is not sung.
    const frames = [];
    for (let k = Math.max(0, frameAt(start)); k < voiced.length && msAt(k) < limit; k++) if (voiced[k]) frames.push(k);
    const weights = texts.map(syllables), total = weights.reduce((a, b) => a + b, 0);
    if (frames.length < texts.length) {
      let acc = 0;
      for (let n = 0; n < texts.length; n++) { words.push({ text: texts[n], at: Math.round(start + (limit - start) * acc / total), line: i }); acc += weights[n]; }
      return;
    }
    let acc = 0;
    for (let n = 0; n < texts.length; n++) {
      const index = Math.min(frames.length - 1, Math.floor(frames.length * acc / total));
      const at = n === 0 ? start : Math.max(msAt(frames[index]), words.at(-1).at + 40);
      words.push({ text: texts[n], at: Math.round(at), line: i });
      acc += weights[n];
    }
  });
  return { words, shiftMs: shift };
}
