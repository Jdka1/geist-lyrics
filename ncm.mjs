// Word timings from NetEase Cloud Music's YRC lyrics: per-word timings that
// NetEase publishes for part of its catalogue. A song matches on exact title,
// a shared artist and a release duration within 2 s of the deck's, so a
// different edit (extended mix, sped-up version) is not used.
import { norm, splitArtists } from './amll.mjs';

const api = 'https://music.163.com/api';
const headers = { 'User-Agent': 'Mozilla/5.0', Cookie: 'os=pc' };
const get = async path => {
  const response = await fetch(`${api}${path}`, { headers });
  if (!response.ok) throw new Error(`NetEase returned ${response.status}`);
  return response.json();
};

const squash = text => text.normalize('NFKC').toLowerCase().replace(/\s+/g, '');

// YRC lines look like `[start,duration](start,duration,0)word (…)word…`.
// Pieces are words or syllables; the plain LRC text of the same line gives the
// word boundaries, falling back to the spaces inside the pieces.
export function parseYrc(yrc, lrc = '') {
  const plain = new Map();
  for (const line of lrc.split('\n')) {
    const text = line.replace(/^(\[[^\]]*\])+/, '').trim();
    if (text) plain.set(squash(text), text.split(/\s+/));
  }
  const lines = [], words = [];
  for (const raw of yrc.split('\n')) {
    if (!/^\[\d+,\d+\]/.test(raw)) continue;
    const pieces = [...raw.matchAll(/\((\d+),\d+,\d+\)([^(]*)/g)].map(([, at, text]) => ({ at: Number(at), text }));
    if (!pieces.length) continue;
    const boundaries = plain.get(squash(pieces.map(piece => piece.text).join('')));
    const lineWords = [];
    if (boundaries) {
      let target = 0, filled = 0, current = null;
      for (const piece of pieces) {
        const text = piece.text.trim();
        if (!text) continue;
        if (!current) { current = { text: '', at: piece.at }; lineWords.push(current); }
        current.text += text;
        filled += squash(text).length;
        while (target < boundaries.length && filled >= squash(boundaries[target]).length) {
          filled -= squash(boundaries[target]).length; target += 1;
          if (filled === 0) current = null;
        }
      }
      lineWords.forEach((word, index) => { if (boundaries[index] && squash(boundaries[index]) === squash(word.text)) word.text = boundaries[index]; });
    } else {
      for (const piece of pieces) {
        const text = piece.text.trim();
        if (!text) continue;
        if (lineWords.length && /^[^\p{L}\p{N}]+$/u.test(text)) lineWords.at(-1).text += text; // stray punctuation
        else lineWords.push({ text, at: piece.at });
      }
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
export async function ncmLyrics(artist, title, durationMs) {
  if (!title || !(durationMs > 0)) return null;
  const key = `${norm(artist)}\u0000${norm(title)}\u0000${Math.round(durationMs / 1000)}`;
  if (results.has(key)) return results.get(key);
  const promise = (async () => {
    const wanted = new Set(splitArtists(artist));
    const search = await get(`/search/get?s=${encodeURIComponent(`${title} ${artist || ''}`)}&type=1&limit=10`);
    const candidates = (search.result?.songs || []).filter(song => norm(song.name) === norm(title) &&
      Math.abs(song.duration - durationMs) <= 2000 &&
      (!wanted.size || song.artists?.some(person => wanted.has(norm(person.name)))));
    for (const song of candidates) {
      const data = await get(`/song/lyric/v1?id=${song.id}&cp=false&tv=0&lv=0&rv=0&kv=0&yv=0&ytv=0&yrv=0`);
      if (!data.yrc?.lyric) continue;
      const timed = parseYrc(data.yrc.lyric, data.lrc?.lyric);
      if (timed.timedWords.length < 8 || timed.timedWords.at(-1).at > durationMs + 1000) continue;
      return { ...timed, ncmId: song.id };
    }
    return null;
  })().catch(error => { console.warn('Could not load NetEase word timings:', error.message); results.delete(key); return null; });
  results.set(key, promise);
  return promise;
}
