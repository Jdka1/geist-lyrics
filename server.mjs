import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { extname, join, normalize } from 'node:path';
import { parseDocument } from 'yaml';
import { beatGrid, findRecording } from './beatgrid.mjs';
import { alignedTimeline, alignment, recordingKind, resolveLocalAudio } from './alignment.mjs';
import { vocalGuidedWords, vocalShift } from './vocal-timing.mjs';
import { amllLyrics } from './amll.mjs';
import { ncmLyrics } from './ncm.mjs';
import { qqLyrics } from './qq.mjs';

const port = Number(process.env.PORT || 8787);
const root = join(process.cwd(), 'public');
const clients = new Set();
const cache = new Map();
let state = { activeDeck: 'A', decks: { A: null, B: null }, updatedAt: Date.now() };
// Latest report from the audio helper (bridge/AudioClock.swift): Rekordbox's output device latency
// and the state of its audio tap. Kick onsets are relayed to displays as they arrive, not stored.
let audio = null;

const demoTracks = [
  { artist: 'Daft Punk', title: 'One More Time', durationMs: 320000, positionMs: 53000, tempo: 1, playing: true, deck: 'A' },
  { artist: 'Robyn', title: 'Dancing On My Own', durationMs: 287000, positionMs: 18000, tempo: 1.04, playing: true, deck: 'B' }
];
if (process.env.GEIST_DEMO) {
  state = { activeDeck: 'A', decks: { A: demoTracks[0], B: demoTracks[1] }, updatedAt: Date.now() };
  setInterval(() => { const now = Date.now(), elapsed = now - state.updatedAt; for (const deck of Object.values(state.decks)) if (deck?.playing) deck.positionMs += elapsed * deck.tempo; state.updatedAt = now; broadcast(); }, 1000);
}

function broadcast(event = 'state', value = state) {
  const body = `event: ${event}\ndata: ${JSON.stringify(value)}\n\n`;
  for (const res of clients) res.write(body);
}
const localOnly = req => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress) && !req.headers.origin;
function sendJson(res, code, value) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
}
const wordTimingDirectory = join(process.cwd(), 'config', 'word-timings');

async function localWordTimings(artist, title, durationMs) {
  if (!(durationMs > 0 && Number.isFinite(durationMs))) return null;
  try {
    const manifest = JSON.parse(await readFile(join(wordTimingDirectory, 'tracks.json'), 'utf8'));
    const normalizeName = value => value?.normalize('NFC').trim().toLowerCase();
    const matches = manifest.filter(track =>
      normalizeName(track.artist) === normalizeName(artist) &&
      normalizeName(track.title) === normalizeName(title) &&
      Math.abs(track.durationMs - durationMs) <= 300
    );
    if (matches.length !== 1) return null;
    const { file } = matches[0];
    if (typeof file !== 'string' || !/^[^/\\]+\.json$/.test(file)) throw new Error('Invalid timing filename');

    const { segments } = JSON.parse(await readFile(join(wordTimingDirectory, file), 'utf8'));
    const lines = [];
    const words = [];
    for (const segment of segments) {
      const lineWords = [];
      for (const token of segment.words) {
        const text = token.word.trim();
        if (!/[\p{L}\p{N}]/u.test(text)) continue;
        if (!Number.isFinite(token.start) || !Number.isFinite(token.end) ||
            token.start < 0 || token.end <= token.start ||
            token.end * 1000 > durationMs + 300 ||
            token.start * 1000 < (words.at(-1)?.at ?? 0)) {
          throw new Error('Invalid or missing word timestamps');
        }
        const word = { text, at: token.start * 1000, end: token.end * 1000 };
        words.push(word);
        lineWords.push(word);
      }
      if (lineWords.length) lines.push({
        at: lineWords[0].at,
        text: segment.text?.trim() || lineWords.map(word => word.text).join(' ')
      });
    }
    if (!words.length) throw new Error('No timed words');
    return { timedLines: lines, timedWords: words, source: 'local' };
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn('Could not load local word timings:', error.message);
    return null;
  }
}

// Word timings measured on one recording whose words are a published lyric
// (e.g. a flip that re-sings another song). The file stores only timings and
// line indices into an LRCLIB record; the text is fetched from LRCLIB.
async function referenceTimings(artist, title, durationMs) {
  if (!(durationMs > 0 && Number.isFinite(durationMs))) return null;
  let entries;
  try {
    entries = JSON.parse(await readFile(join(wordTimingDirectory, 'references.json'), 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn('Could not load reference timings:', error.message);
    return null;
  }
  const normalizeName = value => value?.normalize('NFC').trim().toLowerCase();
  const entry = entries.find(item => normalizeName(item.artist) === normalizeName(artist) &&
    normalizeName(item.title) === normalizeName(title) && Math.abs(item.durationMs - durationMs) <= 1000);
  const id = entry?.lyrics?.lrclibId;
  if (!Number.isInteger(id) || !Array.isArray(entry.lines)) return null;
  const key = `lrclib-record:${id}`;
  let text = cache.get(key);
  if (!text) {
    const response = await fetch(`https://lrclib.net/api/get/${id}`, { headers: { 'User-Agent': 'GEIST-Lyrics/0.1 (local DJ display)' } });
    if (!response.ok) throw new Error(`LRCLIB returned ${response.status}`);
    text = lrcLines((await response.json()).syncedLyrics).map(line => line.text);
    cache.set(key, text);
  }
  const lines = [], words = [];
  for (const [i, line] of entry.lines.entries()) {
    const lineText = text[line.ref];
    if (typeof lineText !== 'string' || !Number.isFinite(line.at)) throw new Error(`reference line ${i} does not match LRCLIB ${id}`);
    lines.push({ at: line.at, text: lineText });
    const tokens = lineText.split(/\s+/).filter(Boolean);
    // A token count that differs from the measured words means the record changed: keep the line, estimate its words.
    const measured = Array.isArray(line.words) && line.words.length === tokens.length ? line.words : null;
    tokens.forEach((token, n) => words.push({ text: token, at: measured?.[n].at ?? line.at, verified: Boolean(measured?.[n].verified), line: i }));
  }
  const timeline = alignedTimeline({ lines, words, verified: entry.verified, lineShiftMs: entry.lineShiftMs });
  if (!timeline) return null;
  return { timedLines: timeline.timedLines, timedWords: timeline.timedWords, source: 'LRCLIB', wordSource: 'aligned-reference',
    alignment: { state: 'done', verified: timeline.verified, reason: entry.measuredOn } };
}

function parseWordTimings(item, durationMs) {
  if (!item.hasWordSync || !item.lyricsfile || !Number.isFinite(durationMs) || durationMs <= 0 ||
      !Number.isFinite(item.duration) || Math.abs(item.duration * 1000 - durationMs) > 2000 ||
      item.lyricsfile.length > 1024 * 1024) return null;
  try {
    const doc = parseDocument(item.lyricsfile, { uniqueKeys: true });
    if (doc.errors.length) return null;
    const data = doc.toJS({ maxAliasCount: 0 });
    if (String(data.version) !== '1.0' || !Array.isArray(data.lines)) return null;
    const lines = [], words = [];
    for (const line of data.lines) {
      if (!Number.isFinite(line.start_ms) || line.start_ms < 0 || typeof line.text !== 'string') return null;
      if (!Array.isArray(line.words) || !line.words.length) return null;
      lines.push({ at: line.start_ms, text: line.text });
      for (const token of line.words) {
        if (typeof token.text !== 'string' || !Number.isFinite(token.start_ms) ||
            token.start_ms < 0 || token.start_ms > durationMs + 2000) return null;
        if (token.text.trim()) words.push({ text: token.text.trim(), at: token.start_ms });
      }
    }
    if (!words.length) return null;
    lines.sort((a, b) => a.at - b.at);
    words.sort((a, b) => a.at - b.at);
    return { timedLines: lines, timedWords: words };
  } catch (error) {
    console.warn('Could not parse LRCLIB word timings:', error.message);
    return null;
  }
}

async function publishedLyrics(artist, title, durationMs) {
  const local = await localWordTimings(artist, title, durationMs);
  if (local) return local;
  const key = `${artist}\u0000${title}\u0000${Math.round(durationMs / 1000)}`.toLowerCase();
  if (cache.has(key)) return cache.get(key);
  const url = new URL('https://lrclib.net/api/get');
  url.searchParams.set('artist_name', artist);
  url.searchParams.set('track_name', title);
  if (durationMs > 0 && Number.isFinite(durationMs)) url.searchParams.set('duration', String(Math.round(durationMs / 1000)));
  let response = await fetch(url, { headers: { 'User-Agent': 'GEIST-Lyrics/0.1 (local DJ display)' } });
  if (response.status === 404 && url.searchParams.has('duration')) {
    url.searchParams.delete('duration');
    response = await fetch(url, { headers: { 'User-Agent': 'GEIST-Lyrics/0.1 (local DJ display)' } });
  }
  if (!response.ok) throw new Error(`LRCLIB returned ${response.status}`);
  const item = await response.json();
  let timed = parseWordTimings(item, durationMs);
  if (!timed && durationMs > 0 && Number.isFinite(durationMs)) {
    try {
      // Field search returns at most 20 records and can miss word-timed ones
      // that free-text search finds (e.g. Treat You Better), so merge both.
      const fielded = new URL('https://lrclib.net/api/search');
      fielded.searchParams.set('artist_name', artist);
      fielded.searchParams.set('track_name', title);
      const freeText = new URL('https://lrclib.net/api/search');
      freeText.searchParams.set('q', `${title} ${artist}`);
      const responses = await Promise.all([fielded, freeText].map(search => fetch(search, { headers: { 'User-Agent': 'GEIST-Lyrics/0.1 (local DJ display)' } }).catch(() => null)));
      const lists = await Promise.all(responses.map(response => (response?.ok ? response.json().catch(() => []) : [])));
      const byId = new Map(lists.flat().filter(record => record && Number.isFinite(record.id)).map(record => [record.id, record]));
      if (byId.size) {
        const records = [...byId.values()];
        const normalized = value => value?.normalize('NFKC').toLowerCase().replace(/[\p{P}\p{S}\s]+/gu, ' ').trim();
        const artistWords = value => normalized(value)?.split(' ').filter(Boolean).sort().join(' ');
        const matches = records.filter(record => record.hasWordSync &&
          normalized(record.trackName) === normalized(item.trackName) &&
          artistWords(record.artistName) === artistWords(item.artistName) &&
          Number.isFinite(record.duration) && Math.abs(record.duration * 1000 - durationMs) <= 2000);
        matches.sort((a, b) => Math.abs(a.duration * 1000 - durationMs) - Math.abs(b.duration * 1000 - durationMs));
        for (const match of matches) {
          timed = parseWordTimings(match, durationMs);
          if (timed) break;
        }
      }
    } catch (error) {
      console.warn('Could not search for word timings:', error.message);
    }
  }
  const result = { syncedLyrics: item.syncedLyrics || null, plainLyrics: item.plainLyrics || null, source: 'LRCLIB', ...timed };
  cache.set(key, result);
  return result;
}
function lrcLines(raw) {
  return (raw || '').split(/\r?\n/).flatMap(line => {
    const text = line.replace(/(?:\[\d{1,2}:\d{2}(?:\.\d{1,3})?\])+/g, '').trim();
    return [...line.matchAll(/\[(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?\]/g)].map(m => ({ at: (+m[1] * 60 + +m[2]) * 1000 + +(m[3] || 0).padEnd(3, '0'), text }));
  }).filter(line => line.text).sort((a, b) => a.at - b.at);
}
function displayWords(text) {
  let depth = 0, kept = '';
  for (const character of text) {
    if (character === '(') depth++;
    else if (character === ')' && depth) depth--;
    else if (!depth) kept += character;
  }
  return kept.split(/\s+/).map(word => word.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '')).filter(Boolean);
}

// Adds timings tied to the exact recording Rekordbox analysed:
//  - local file: forced alignment of the lyric lines to its audio (background job);
//  - any analysed track: Rekordbox's vocal detection, used to correct a constant
//    offset in published timings and to guide estimated word placement.
// Local files without an artist tag usually show "Song - Artist" as the title.
function songName(artist, title) {
  if (artist) return { artist, title };
  const parts = title.split(/\s+[-–—]\s+/);
  return parts.length > 1 ? { artist: parts.pop(), title: parts.join(' - ') } : { artist: '', title };
}

async function lyrics(deckArtist, deckTitle, durationMs, bpm) {
  const { artist, title } = songName(deckArtist, deckTitle);
  const local = await localWordTimings(artist, title, durationMs);
  if (local) return { ...local, wordSource: 'local' };
  const found = durationMs > 0 ? await findRecording(deckTitle, durationMs, bpm).catch(() => null) : null;
  const reference = await referenceTimings(artist, title, durationMs).catch(error => { console.warn('Could not use reference timings:', error.message); return null; });
  if (reference) {
    if (found?.vocal && !found.ambiguous) reference.guidedWords = vocalGuidedWords(reference.timedLines, found.vocal, { splitWords: displayWords }).words;
    return reference;
  }
  const spotifyId = found && !found.ambiguous ? found.recording.match(/spotify:track:([A-Za-z0-9]+)/)?.[1] : null;
  const [published, amll, ncm, qq] = await Promise.all([
    publishedLyrics(artist, title, durationMs).catch(error => ({ source: 'LRCLIB', error: error.message })),
    amllLyrics(artist, title, durationMs, spotifyId),
    ncmLyrics(artist, title, durationMs),
    qqLyrics(artist, title, durationMs)
  ]);
  if (published.source === 'local') return { ...published, wordSource: 'local' };
  const result = { ...published, wordSource: published.timedWords ? 'lrclib' : null };
  // Word timings published for this release: AMLL and NetEase outrank LRCLIB
  // (NetEase was closer to measured words); QQ Music fills in when none has them.
  if (amll) Object.assign(result, { timedLines: amll.timedLines, timedWords: amll.timedWords, wordSource: 'amll', amllMatch: amll.matchedBy });
  else if (ncm) Object.assign(result, { timedLines: ncm.timedLines, timedWords: ncm.timedWords, wordSource: 'netease', ncmId: ncm.ncmId });
  else if (qq && !result.timedWords) Object.assign(result, { timedLines: qq.timedLines, timedWords: qq.timedWords, wordSource: 'qq', qqId: qq.qqId });
  if (!result.syncedLyrics && !result.timedLines && published.error) throw new Error(published.error);
  const lines = result.timedLines?.filter(line => line.text.trim()) || lrcLines(result.syncedLyrics);
  if (!lines.length || !(durationMs > 0)) return result;
  const kind = found && !found.ambiguous ? recordingKind(found.recording) : 'unknown';
  result.recording = { kind, ambiguous: Boolean(found?.ambiguous), vocalActivity: Boolean(found?.vocal && !found.ambiguous) };
  if (found?.vocal && !found.ambiguous) {
    const guided = vocalGuidedWords(lines, found.vocal, { splitWords: displayWords });
    result.timedLines ??= lines;
    result.guidedWords = guided.words;
    if (result.timedWords) {
      const shift = vocalShift(lines.map(line => line.at), found.vocal);
      if (shift) {
        result.timedLines = result.timedLines.map(line => ({ ...line, at: line.at + shift }));
        result.timedWords = result.timedWords.map(word => ({ ...word, at: word.at + shift }));
        result.wordSource = `${result.wordSource}+vocal-offset`;
        result.offsetMs = shift;
      }
    }
  }
  if (kind !== 'file') {
    result.alignment = { state: 'unavailable', reason: kind === 'stream' ? 'streamed track: Rekordbox does not expose its audio' : 'the exact recording could not be identified' };
    return result;
  }
  const audio = await resolveLocalAudio(found.recording, found.durationMs);
  if (!audio) {
    result.alignment = { state: 'unavailable', reason: 'the local audio file was not found' };
    return result;
  }
  const job = await alignment(audio, lines, `${artist} — ${title}`);
  result.alignment = { state: job.state, reason: job.reason };
  if (job.state === 'done') {
    const timeline = alignedTimeline(job.record);
    if (timeline) {
      Object.assign(result, { timedLines: timeline.timedLines, timedWords: timeline.timedWords, wordSource: 'aligned' });
      result.alignment.verified = timeline.verified;
      delete result.offsetMs;
      // Placement guided by the aligned lines is better than by published ones.
      if (found.vocal) result.guidedWords = vocalGuidedWords(timeline.timedLines, found.vocal, { splitWords: displayWords }).words;
    } else {
      result.alignment = { state: 'rejected', reason: 'too few words could be verified against the recording', verified: job.record.verified };
    }
  }
  return result;
}
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' };
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  if (req.method === 'GET' && url.pathname === '/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    clients.add(res); res.write(`event: state\ndata: ${JSON.stringify(state)}\n\n`);
    if (audio) res.write(`event: audio\ndata: ${JSON.stringify(audio)}\n\n`);
    req.on('close', () => clients.delete(res)); return;
  }
  if (req.method === 'GET' && url.pathname === '/api/health') return sendJson(res, 200, { ok: true, mode: process.env.GEIST_DEMO ? 'demo' : 'bridge', stateAgeMs: Date.now() - state.updatedAt, audio: audio && { device: audio.output?.device ?? null, presentationMs: audio.output?.presentationMs ?? null, tap: audio.tap?.state ?? null, silentMs: audio.tap?.silentMs ?? null, ageMs: Date.now() - audio.receivedAt } });
  if (req.method === 'GET' && url.pathname === '/api/lyrics') {
    const artist = url.searchParams.get('artist'), title = url.searchParams.get('title');
    if (!title) return sendJson(res, 400, { error: 'title is required' });
    try { return sendJson(res, 200, await lyrics(artist || '', title, Number(url.searchParams.get('durationMs')), Number(url.searchParams.get('bpm')) || 0)); } catch (error) { return sendJson(res, 502, { error: error.message }); }
  }
  if (req.method === 'GET' && url.pathname === '/api/beatgrid') {
    const title = url.searchParams.get('title'), durationMs = Number(url.searchParams.get('durationMs')), bpm = Number(url.searchParams.get('bpm'));
    if (!title || !(durationMs > 0)) return sendJson(res, 400, { error: 'title and durationMs are required' });
    try { return sendJson(res, 200, (await beatGrid(title, durationMs, bpm)) || { beats: [] }); } catch (error) { return sendJson(res, 500, { error: error.message }); }
  }
  if (req.method === 'POST' && url.pathname === '/api/audio') {
    if (!localOnly(req)) return sendJson(res, 403, { error: 'local bridge only' });
    let text = ''; for await (const chunk of req) text += chunk;
    try {
      const incoming = JSON.parse(text);
      if (incoming.type !== 'audio' || (incoming.onsets && !Array.isArray(incoming.onsets))) throw new Error('invalid audio report');
      const { onsets, ...status } = incoming;
      if ('output' in status || 'tap' in status) audio = { ...audio, ...status, receivedAt: Date.now() };
      broadcast('audio', incoming); return sendJson(res, 202, { ok: true });
    } catch (error) { return sendJson(res, 400, { error: error.message }); }
  }
  if (req.method === 'POST' && url.pathname === '/api/state') {
    if (!localOnly(req)) return sendJson(res, 403, { error: 'local bridge only' });
    let text = ''; for await (const chunk of req) text += chunk;
    try {
      const incoming = JSON.parse(text);
      if (!incoming.decks || !['A', 'B'].includes(incoming.activeDeck)) throw new Error('invalid deck state');
      state = { ...incoming, updatedAt: Date.now() }; broadcast(); return sendJson(res, 202, { ok: true });
    } catch (error) { return sendJson(res, 400, { error: error.message }); }
  }
  if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' });
  const relative = normalize(url.pathname === '/' ? '/index.html' : url.pathname).replace(/^\/+/, '');
  const file = join(root, relative);
  if (!file.startsWith(root)) return sendJson(res, 403, { error: 'forbidden' });
  try { await stat(file); res.writeHead(200, { 'Content-Type': types[extname(file)] || 'application/octet-stream' }); createReadStream(file).pipe(res); }
  catch { sendJson(res, 404, { error: 'not found' }); }
});
server.listen(port, '0.0.0.0', () => console.log(`GΞIST Lyrics: http://127.0.0.1:${port}`));
