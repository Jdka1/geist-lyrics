// Word timings measured from the exact local recording. When Rekordbox's
// analysis names a local audio file, align/word_align.py separates the vocal
// stem and force-aligns the published lyric lines to it. Jobs run one at a
// time at low CPU priority and results are cached under config/word-timings.
// Streamed tracks have no accessible audio and are never aligned here.
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, extname, isAbsolute, join } from 'node:path';

const base = process.cwd();
const python = process.env.GEIST_ALIGN_PYTHON || join(base, 'build', 'align-venv', 'bin', 'python');
const script = join(base, 'align', 'word_align.py');
const cacheDirectory = join(base, 'config', 'word-timings', 'aligned');
const enabled = process.env.GEIST_ALIGN !== 'off';
const musicRoots = [
  ...(process.env.GEIST_MUSIC_ROOTS ? process.env.GEIST_MUSIC_ROOTS.split(':') : []),
  join(homedir(), 'Music', 'PioneerDJ', 'Imported from Device'),
  join(homedir(), 'Music', 'PioneerDJ'),
  join(homedir(), 'Music')
];
const MIN_VERIFIED = 0.3;

const audioExtensions = new Set(['.mp3', '.m4a', '.aac', '.wav', '.aif', '.aiff', '.flac', '.alac', '.ogg']);

export function recordingKind(recording) {
  if (!recording) return 'unknown';
  if (/^\?\/(spotify|tidal|beatport|soundcloud|applemusic)[:/]/i.test(recording)) return 'stream';
  return audioExtensions.has(extname(recording).toLowerCase()) ? 'file' : 'unknown';
}

let audioIndex, audioIndexedAt = 0;
async function audioFilesByName() {
  if (audioIndex && Date.now() - audioIndexedAt < 5 * 60 * 1000) return audioIndex;
  const found = new Map();
  const walk = async (dir, depth) => {
    for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      if (entry.name.startsWith('.')) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory() && depth < 6) await walk(full, depth + 1);
      else if (entry.isFile() && audioExtensions.has(extname(entry.name).toLowerCase())) {
        if (!found.has(entry.name)) found.set(entry.name, []);
        found.get(entry.name).push(full);
      }
    }
  };
  for (const root of musicRoots) await walk(root, 0);
  audioIndex = found; audioIndexedAt = Date.now();
  return found;
}

const probeDuration = path => new Promise(resolve => execFile('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', path], (error, stdout) => resolve(error ? NaN : Number(stdout) * 1000)));

// Rekordbox stores an absolute path, one relative to its import root, or
// (for some imported tracks) only "?/<file name>". A name-only match must
// also have the duration Rekordbox analysed, so a different file with the
// same name is never aligned.
export async function resolveLocalAudio(recording, durationMs) {
  if (recordingKind(recording) !== 'file') return null;
  let candidates;
  if (recording.startsWith('?/')) candidates = (await audioFilesByName()).get(basename(recording)) || [];
  else candidates = isAbsolute(recording) ? [recording, ...musicRoots.map(root => join(root, recording))] : musicRoots.map(root => join(root, recording));
  for (const path of [...new Set(candidates)]) {
    try {
      const info = await stat(path);
      if (!info.isFile()) continue;
      if (durationMs > 0 && !(Math.abs(await probeDuration(path) - durationMs) <= 500)) continue;
      return { path, size: info.size, mtimeMs: Math.round(info.mtimeMs) };
    } catch {}
  }
  return null;
}

const jobs = new Map();
const queue = [];
let running = false;
let available;

async function alignerAvailable() {
  available ??= Promise.all([access(python), access(script)]).then(() => true, () => false);
  return available;
}

function cacheKey(audio, lines) {
  const hash = createHash('sha256');
  hash.update(JSON.stringify([2, audio.path, audio.size, audio.mtimeMs, lines.map(line => [Math.round(line.at), line.text])]));
  return hash.digest('hex').slice(0, 24);
}

function runAligner(job) {
  return new Promise((resolve, reject) => {
    const child = spawn('nice', ['-n', '15', python, script], {
      env: { ...process.env, GEIST_ALIGN_THREADS: process.env.GEIST_ALIGN_THREADS || '2', PYTORCH_ENABLE_MPS_FALLBACK: '1' },
      stdio: ['pipe', 'pipe', 'pipe']
    });
    let stdout = '', stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), 15 * 60 * 1000);
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4000); });
    child.on('error', reject);
    child.on('close', code => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(`aligner exited with ${code}: ${stderr.trim().split('\n').at(-1) || ''}`));
      try { resolve(JSON.parse(stdout)); } catch (error) { reject(error); }
    });
    child.stdin.end(JSON.stringify({ audio: job.audio.path, lines: job.lines }));
  });
}

async function drain() {
  if (running) return;
  running = true;
  while (queue.length) {
    const job = queue.shift();
    job.state = 'running';
    const started = Date.now();
    try {
      const result = await runAligner(job);
      await mkdir(cacheDirectory, { recursive: true });
      const file = join(cacheDirectory, `${job.key}.json`);
      const record = { version: 2, model: 'htdemucs + MMS_FA', createdAt: new Date().toISOString(), seconds: Math.round((Date.now() - started) / 1000), lines: job.lines, ...result };
      await writeFile(`${file}.tmp`, JSON.stringify(record));
      await rename(`${file}.tmp`, file);
      job.state = 'done';
      job.record = record;
      console.log(`Aligned ${job.label} in ${record.seconds} s (${Math.round(result.verified * 100)}% of words verified)`);
    } catch (error) {
      job.state = 'failed';
      job.error = error.message;
      console.warn(`Could not align ${job.label}: ${error.message}`);
    }
  }
  running = false;
}

// Returns { state: 'done', record } | { state: 'pending' } | { state: 'failed' | 'unavailable', reason }.
export async function alignment(audio, lines, label) {
  const key = cacheKey(audio, lines);
  const known = jobs.get(key);
  if (known?.state === 'done') return { state: 'done', record: known.record };
  if (known?.state === 'queued') {
    // The deck asked again: it is loaded now, so it goes ahead of queued work.
    queue.splice(queue.indexOf(known), 1);
    queue.unshift(known);
  }
  if (known && known.state !== 'failed') return { state: 'pending' };
  if (known?.state === 'failed') return { state: 'failed', reason: known.error };
  try {
    const record = JSON.parse(await readFile(join(cacheDirectory, `${key}.json`), 'utf8'));
    jobs.set(key, { state: 'done', record });
    return { state: 'done', record };
  } catch {}
  if (!enabled) return { state: 'unavailable', reason: 'alignment is turned off (GEIST_ALIGN=off)' };
  if (!await alignerAvailable()) return { state: 'unavailable', reason: 'the optional aligner is not installed (npm run setup-align)' };
  const job = { key, audio, lines, label, state: 'queued' };
  jobs.set(key, job);
  queue.push(job);
  drain();
  return { state: 'pending' };
}

const syllables = word => Math.max(1, (word.toLowerCase().normalize('NFKD').replace(/[^a-z]/g, '').match(/[aeiouy]+/g) || []).length);

// Verified words keep their measured times. Unverified words in an accepted
// alignment are placed between verified neighbours in the same line and
// marked as estimated; lines with no verified word fall back to the line
// time plus the measured offset.
export function alignedTimeline(record) {
  if (!record || !(record.verified >= MIN_VERIFIED)) return null;
  const shift = record.lineShiftMs || 0;
  const lines = record.lines.map(line => ({ ...line, at: line.at + shift }));
  const byLine = new Map();
  for (const word of record.words) {
    if (!byLine.has(word.line)) byLine.set(word.line, []);
    byLine.get(word.line).push(word);
  }
  const words = [];
  lines.forEach((line, i) => {
    const group = byLine.get(i);
    if (!group) return;
    const next = lines[i + 1]?.at ?? line.at + 6000;
    const anchors = group.map((word, n) => (word.verified ? n : -1)).filter(n => n >= 0);
    const placed = group.map(word => ({ text: word.text, at: word.verified ? word.at : null, line: i }));
    if (!anchors.length) {
      const total = group.reduce((sum, word) => sum + syllables(word.text), 0);
      let acc = 0;
      placed.forEach((word, n) => { word.at = Math.round(line.at + (next - line.at) * acc / total); word.estimated = true; acc += syllables(group[n].text); });
    } else {
      const first = anchors[0];
      if (first > 0) { // words before the first verified one: about 250 ms per syllable, not before the line
        const weights = placed.slice(0, first).map(word => syllables(word.text)), total = weights.reduce((a, b) => a + b, 0);
        const anchor = placed[first].at;
        const start = Math.min(Math.max(line.at, anchor - total * 250), anchor - first * 60);
        let acc = 0;
        for (let n = 0; n < first; n++) { placed[n].at = Math.round(start + (anchor - start) * acc / total); placed[n].estimated = true; acc += weights[n]; }
      }
      for (let k = 0; k + 1 < anchors.length; k++) if (anchors[k + 1] - anchors[k] > 1) {
        const a = anchors[k], b = anchors[k + 1];
        const weights = placed.slice(a, b).map(word => syllables(word.text)), total = weights.reduce((x, y) => x + y, 0);
        let acc = weights[0];
        for (let n = a + 1; n < b; n++) { placed[n].at = Math.round(placed[a].at + (placed[b].at - placed[a].at) * acc / total); placed[n].estimated = true; acc += weights[n - a]; }
      }
      const last = anchors.at(-1);
      if (last < placed.length - 1) {
        const weights = placed.slice(last).map(word => syllables(word.text)), total = weights.reduce((a, b) => a + b, 0);
        const span = Math.min(total * 250, Math.max(200, next - placed[last].at));
        let acc = weights[0];
        for (let n = last + 1; n < placed.length; n++) { placed[n].at = Math.round(placed[last].at + span * acc / total); placed[n].estimated = true; acc += weights[n - last]; }
      }
    }
    for (const word of placed) words.push(word);
  });
  for (let n = 1; n < words.length; n++) if (words[n].at <= words[n - 1].at) words[n].at = words[n - 1].at + 1;
  const timedLines = lines.map((line, i) => ({ at: words.find(word => word.line === i && !word.estimated)?.at ?? line.at, text: line.text }));
  for (let n = 1; n < timedLines.length; n++) if (timedLines[n].at < timedLines[n - 1].at) timedLines[n].at = timedLines[n - 1].at;
  return { timedLines, timedWords: words, verified: record.verified, lineShiftMs: shift };
}
