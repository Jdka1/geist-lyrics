// Finds the beat grid Rekordbox analysed for the loaded track so the strobe
// follows real beats. Reads only Rekordbox's local analysis files (ANLZ .DAT
// for the PQTZ beat grid, .EXT for the exact duration). Rekordbox protects
// streaming-track titles, so tracks are matched by exact duration and BPM,
// preferring a local file whose name contains the title. Nothing leaves the machine.
import { readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { parseVocalActivity } from './vocal-timing.mjs';
import { beatEnergy, estimateSections, parseThreeBand } from './structure.mjs';

const analysisRoot = process.env.GEIST_ANLZ_DIR || join(homedir(), 'Library', 'Pioneer', 'rekordbox', 'share', 'PIONEER', 'USBANLZ');

export function eachTag(buffer, visit) {
  if (buffer.length < 12 || buffer.toString('latin1', 0, 4) !== 'PMAI') throw new Error('Not an analysis file');
  for (let o = buffer.readUInt32BE(4); o + 12 <= buffer.length;) {
    const tag = buffer.toString('latin1', o, o + 4), headerLength = buffer.readUInt32BE(o + 4), tagLength = buffer.readUInt32BE(o + 8);
    if (tagLength < 12 || o + tagLength > buffer.length) break;
    visit(tag, buffer.subarray(o, o + tagLength), headerLength);
    o += tagLength;
  }
}

export function parseAnalysis(dat, ext) {
  let path = '', beats = [], durationMs = 0;
  eachTag(dat, (tag, section, headerLength) => {
    if (tag === 'PPTH') {
      const length = section.readUInt32BE(12);
      path = Buffer.from(section.subarray(headerLength, headerLength + length)).swap16().toString('utf16le').replace(/\0+$/, '');
    }
    if (tag === 'PQTZ') {
      const count = section.readUInt32BE(20);
      for (let i = 0; i < count && headerLength + i * 8 + 8 <= section.length; i++) {
        const entry = headerLength + i * 8;
        beats.push({ beat: section.readUInt16BE(entry), bpm: section.readUInt16BE(entry + 2) / 100, at: section.readUInt32BE(entry + 4) });
      }
    }
  });
  let phrases = [];
  // PWV3 holds 150 detail-waveform entries per second of audio; PSSI holds Rekordbox's phrase analysis.
  if (ext) eachTag(ext, (tag, section, headerLength) => {
    if (tag === 'PWV3') durationMs = section.readUInt32BE(16) / 150 * 1000;
    if (tag === 'PSSI') phrases = parsePhrases(section, headerLength);
  });
  if (!durationMs && beats.length) durationMs = beats.at(-1).at;
  return { path, beats, durationMs, phrases };
}

// Rekordbox 6+ masks the PSSI body with a fixed key offset by the entry count
// (documented by the Deep Symmetry crate-digger project).
const phraseMask = [0xCB, 0xE1, 0xEE, 0xFA, 0xE5, 0xEE, 0xAD, 0xEE, 0xE9, 0xD2, 0xE9, 0xEB, 0xE1, 0xE9, 0xF3, 0xE8, 0xE9, 0xF4, 0xE1];
const highMood = { 1: 'intro', 2: 'build', 3: 'break', 5: 'drop', 6: 'outro' };
const otherMood = { 1: 'intro', 2: 'verse', 3: 'verse', 4: 'verse', 5: 'verse', 6: 'verse', 7: 'verse', 8: 'build', 9: 'drop', 10: 'outro' };
export function parsePhrases(section, headerLength) {
  if (section.length < headerLength) return [];
  const data = Buffer.from(section), count = data.readUInt16BE(16);
  if (data.readUInt16BE(18) < 1 || data.readUInt16BE(18) > 3) for (let x = 0; x + 18 < data.length; x++) data[x + 18] ^= (phraseMask[x % 19] + count) & 0xFF;
  const mood = data.readUInt16BE(18), endBeat = data.readUInt16BE(26);
  if (mood < 1 || mood > 3) return [];
  const roles = mood === 1 ? highMood : otherMood, phrases = [];
  for (let i = 0; i < count && headerLength + i * 24 + 24 <= data.length; i++) {
    const o = headerLength + i * 24;
    phrases.push({ start: data.readUInt16BE(o + 2) - 1, role: roles[data.readUInt16BE(o + 4)] || 'verse', fill: data[o + 21] ? data.readUInt16BE(o + 22) - 1 : null });
  }
  phrases.forEach((phrase, i) => { phrase.end = phrases[i + 1]?.start ?? endBeat - 1; });
  return phrases.filter(phrase => phrase.end > phrase.start);
}

function recordingDetails(ex2) {
  let recording = '', vocal = null;
  try {
    eachTag(ex2, (tag, section, headerLength) => {
      if (tag === 'PPTH') recording = Buffer.from(section.subarray(headerLength, headerLength + section.readUInt32BE(12))).swap16().toString('utf16le').replace(/\0+$/, '');
      if (tag === 'PVDI') vocal = parseVocalActivity(section, headerLength);
    });
  } catch {}
  return { recording, vocal };
}

async function analysisFiles(dir, depth = 0) {
  const found = [];
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const full = join(dir, entry.name);
    if (entry.isDirectory() && depth < 3) found.push(...await analysisFiles(full, depth + 1));
    else if (entry.isFile() && entry.name === 'ANLZ0000.DAT') found.push(full);
  }
  return found;
}

let index = [], indexedAt = 0, indexedFiles = new Set(), building;
async function buildIndex() {
  const tracks = [], started = Date.now(), files = await analysisFiles(analysisRoot);
  for (const file of files) {
    try {
      const [dat, ext, ex2] = await Promise.all([readFile(file), readFile(file.replace(/\.DAT$/, '.EXT')).catch(() => null), readFile(file.replace(/\.DAT$/, '.2EX')).catch(() => null)]);
      const track = parseAnalysis(dat, ext);
      // .2EX names the exact recording (a file path or a streaming track ID)
      // and holds Rekordbox's vocal detection for it.
      if (ex2) Object.assign(track, recordingDetails(ex2));
      if (track.beats.length >= 8) tracks.push(Object.assign(track, { file }));
    } catch {}
  }
  index = tracks; indexedAt = started; indexedFiles = new Set(files);
}
async function refresh(force) {
  if (!force && indexedAt) return;
  if (force && Date.now() - indexedAt < 15000) return; // newly analysed tracks: rescan at most every 15 s
  await rebuild();
}
async function rebuild() {
  building ??= buildIndex().finally(() => { building = undefined; });
  await building;
}
// Analysing a track again rewrites its analysis files or adds new ones.
async function reanalysed(file) {
  const times = await Promise.all(['.DAT', '.EXT', '.2EX'].map(ext => stat(file.replace(/\.DAT$/, ext)).then(info => info.mtimeMs, () => 0)));
  return Math.max(...times) > indexedAt || (await analysisFiles(analysisRoot)).some(found => !indexedFiles.has(found));
}

const norm = text => String(text || '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
function dominantBpm(beats) {
  const counts = new Map();
  for (const { bpm } of beats) counts.set(bpm, (counts.get(bpm) || 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1])[0][0];
}
function find(title, durationMs, bpm) {
  const name = norm(title);
  return index.map(track => {
    const gap = Math.abs(track.durationMs - durationMs);
    const bpmGap = bpm > 0 ? Math.min(...[dominantBpm(track.beats), track.beats[0].bpm].map(value => Math.abs(value - bpm))) : 0;
    const named = name.length >= 3 && norm(basename(track.recording || track.path)).includes(name);
    return { track, gap, bpmGap, named };
  }).filter(item => item.gap <= 400 && item.bpmGap <= 0.06)
    .sort((a, b) => (b.named - a.named) || (a.bpmGap - b.bpmGap) || (a.gap - b.gap) || (!!b.track.phrases?.length - !!a.track.phrases?.length));
}

async function locate(title, durationMs, bpm) {
  await refresh(false);
  let matches = find(title, durationMs, bpm);
  if (!matches.length) { await refresh(true); matches = find(title, durationMs, bpm); }
  return matches;
}

// The analysed recording behind a deck: its path or streaming ID, exact
// duration and vocal activity. Ambiguous matches are reported, not guessed.
export async function findRecording(title, durationMs, bpm) {
  const matches = await locate(title, durationMs, bpm);
  if (!matches.length) return null;
  const best = matches[0];
  // Re-analysed copies of one recording are not ambiguous; different recordings are.
  const ambiguous = !best.named && new Set(matches.map(match => match.track.recording)).size > 1;
  return { recording: best.track.recording || '', vocal: best.track.vocal, durationMs: best.track.durationMs, candidates: matches.length, named: best.named, ambiguous };
}

const results = new Map();
export async function beatGrid(title, durationMs, bpm) {
  const key = `${norm(title)}\u0000${Math.round(durationMs / 100)}\u0000${bpm}`;
  const cached = results.get(key);
  if (cached && (cached.result.phrases.length || Date.now() - cached.checkedAt < 15000)) return cached.result;
  // No phrase analysis yet: the track may have been analysed again since (with phrase analysis
  // switched on in Rekordbox), so look for newer analysis files at most every 15 s.
  if (cached) {
    cached.checkedAt = Date.now();
    if (!await reanalysed(cached.file)) return cached.result;
    await rebuild();
  }
  const matches = await locate(title, durationMs, bpm);
  if (!matches.length) return null;
  const best = matches[0], beats = best.track.beats, phrases = best.track.phrases || [];
  const result = { beats: beats.map(({ beat, at }) => ({ beat, at })), phrases, candidates: matches.length, named: best.named };
  // Each beat's kick and band energy from the 3-band waveform, and phrases estimated from it
  // when Rekordbox has no phrase analysis for the track.
  try {
    let wave = null;
    eachTag(await readFile(best.track.file.replace(/\.DAT$/, '.2EX')), (tag, section, headerLength) => { if (tag === 'PWV7') wave = parseThreeBand(section, headerLength); });
    if (wave) {
      result.energy = beatEnergy(wave, beats);
      if (!phrases.length) result.estimatedPhrases = estimateSections(result.energy, beats);
    }
  } catch {}
  results.set(key, { result, file: best.track.file, checkedAt: Date.now() });
  return result;
}
