// Word timings from the AMLL TTML database (github.com/amll-dev/amll-ttml-db,
// CC0): hand-made, syllable-level lyrics contributed for specific releases.
// A track matches by its Spotify ID (exact recording) or by title and
// artists, confirmed by the NetEase release duration so a different edit
// (extended mix, sped-up version) is not used.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const repository = 'https://raw.githubusercontent.com/amll-dev/amll-ttml-db/main';
const cacheDirectory = join(process.cwd(), 'build', 'amll');
const headers = { 'User-Agent': 'GEIST-Lyrics/0.1 (local DJ display)' };
const DAY = 24 * 60 * 60 * 1000;

let index = null, indexedAt = 0, loading;
async function loadIndex() {
  if (index && Date.now() - indexedAt < DAY) return index;
  loading ??= (async () => {
    const file = join(cacheDirectory, 'raw-lyrics-index.jsonl');
    let text;
    try {
      const response = await fetch(`${repository}/metadata/raw-lyrics-index.jsonl`, { headers });
      if (!response.ok) throw new Error(`AMLL index returned ${response.status}`);
      text = await response.text();
      await mkdir(cacheDirectory, { recursive: true });
      await writeFile(file, text);
    } catch (error) {
      text = await readFile(file, 'utf8').catch(() => null); // offline: last good copy
      if (!text) throw error;
    }
    index = text.trim().split('\n').flatMap(line => {
      try {
        const entry = JSON.parse(line);
        const meta = Object.fromEntries(entry.metadata || []);
        return [{ file: entry.rawLyricFile, title: meta.musicName?.[0] || '', artists: meta.artists || [], spotify: meta.spotifyId || [], ncm: meta.ncmMusicId || [] }];
      } catch { return []; }
    });
    indexedAt = Date.now();
    return index;
  })().finally(() => { loading = undefined; });
  return loading;
}

export const norm = text => String(text || '').normalize('NFKC').toLowerCase().replace(/[’']/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
export const splitArtists = text => String(text || '').split(/\s*(?:,|&|\band\b|\bx\b|\bfeat\.?|\bft\.?|\bwith\b|;|\/)\s*/i).map(norm).filter(Boolean);

const ncmDurations = new Map();
async function ncmDuration(id) {
  if (!ncmDurations.has(id)) ncmDurations.set(id, (async () => {
    const response = await fetch(`https://music.163.com/api/song/detail?ids=[${encodeURIComponent(id)}]`, { headers: { 'User-Agent': 'Mozilla/5.0' } });
    const data = response.ok ? await response.json() : null;
    return Number(data?.songs?.[0]?.duration) || null;
  })().catch(() => null));
  return ncmDurations.get(id);
}

function seconds(value) {
  if (!value) return NaN;
  return value.split(':').reduce((total, part) => total * 60 + Number(part), 0);
}
const decode = text => text.replace(/&apos;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

// TTML <p> lines hold timed syllable <span>s; spans not separated by
// whitespace form one word. Translations, romanisations and background
// vocals (shown in parentheses elsewhere in Geist) are left out.
export function parseTtml(ttml) {
  const lines = [], words = [];
  for (const [, inner] of ttml.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/g)) {
    let body = inner;
    for (let previous; previous !== body;) { previous = body; body = body.replace(/<span\b[^>]*ttm:role="x-[^"]*"[^>]*>(?:(?!<span\b)[\s\S])*?<\/span>/g, ''); }
    const lineWords = [];
    let joinNext = false;
    for (const [, gap, attrs, text] of body.matchAll(/(\s*)<span\b([^>]*)>([^<]*)<\/span>/g)) {
      const begin = seconds(attrs.match(/\bbegin="([^"]+)"/)?.[1]);
      const syllable = decode(text);
      if (!Number.isFinite(begin) || !syllable.trim()) continue;
      if (lineWords.length && joinNext && !gap) lineWords.at(-1).text += syllable.trim();
      else lineWords.push({ text: syllable.trim(), at: Math.round(begin * 1000) });
      joinNext = !/\s$/.test(syllable);
    }
    if (!lineWords.length) continue;
    lines.push({ at: lineWords[0].at, text: lineWords.map(word => word.text).join(' ') });
    words.push(...lineWords);
  }
  lines.sort((a, b) => a.at - b.at);
  words.sort((a, b) => a.at - b.at);
  return { timedLines: lines, timedWords: words };
}

const results = new Map();
export async function amllLyrics(artist, title, durationMs, spotifyId) {
  const key = `${norm(artist)}\u0000${norm(title)}\u0000${Math.round(durationMs / 1000)}\u0000${spotifyId || ''}`;
  if (results.has(key)) return results.get(key);
  const promise = (async () => {
    const entries = await loadIndex();
    let match = spotifyId ? entries.find(entry => entry.spotify.includes(spotifyId)) : null;
    let matchedBy = match && 'spotify';
    if (!match && durationMs > 0) {
      const wanted = new Set(splitArtists(artist));
      const candidates = entries.filter(entry => norm(entry.title) === norm(title) && entry.artists.length &&
        entry.artists.map(norm).every(name => wanted.has(name)) && [...wanted].every(name => entry.artists.map(norm).includes(name)));
      for (const entry of candidates) {
        for (const id of entry.ncm) {
          const duration = await ncmDuration(id);
          if (duration && Math.abs(duration - durationMs) <= 2000) { match = entry; matchedBy = 'title, artists and release duration'; break; }
        }
        if (match) break;
      }
    }
    if (!match) return null;
    const response = await fetch(`${repository}/raw-lyrics/${encodeURIComponent(match.file)}`, { headers });
    if (!response.ok) throw new Error(`AMLL lyrics returned ${response.status}`);
    const timed = parseTtml(await response.text());
    if (!timed.timedWords.length || (durationMs > 0 && timed.timedWords.at(-1).at > durationMs + 1000)) return null;
    return { ...timed, matchedBy };
  })().catch(error => { console.warn('Could not load AMLL word timings:', error.message); results.delete(key); return null; });
  results.set(key, promise);
  return promise;
}
