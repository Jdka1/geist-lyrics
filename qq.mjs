// Word timings from QQ Music's QRC lyrics: per-word timings that QQ Music
// publishes for a large part of its catalogue, including Western releases.
// A song matches on exact title, a shared artist and a release duration within
// 2 s of the deck's, so a different edit (extended mix, sped-up version) is not
// used. QRC is zlib data encrypted with QQ's Triple-DES variant (below).
import { inflateSync } from 'node:zlib';
import { norm, splitArtists } from './amll.mjs';

// ---- QRC decryption -------------------------------------------------------
// DES as in FIPS 46-3, except for two S-box entries that QQ's implementation
// changes, little-endian 32-bit halves, and a key schedule with a bug. The key
// is a fixed public constant, so its 3 × 16 round keys (decrypt order) are
// listed here instead of reproducing that schedule.
const ROUND_KEYS = `
f03a0018caa2 3082024b5020 d0808e191419 4984a0408e98 532401c28864 042d85041061 01691007508a 1048496a001f 13109032b041 2502890462c9 a90113dc0086 02c123300606 64c140a1e200 4054568b2050 00b640144c11 20182600682c
30a04440a0c9 c03c5464a459 44e6402b944a 42d5220cd422 e881430c4c64 21c20bc8c8d0 21119281c619 3408d19b1600 085950191236 04694d1548a4 0365010028d5 490da1a3a095 d1a089230683 1186821e0007 7018864640c4 003e2044a8c2
d02c0400ca82 10a404434220 50288c981011 190c80000e88 132089c2c024 0d0989081041 0b4111054488 0641494a8016 075110721040 244251046209 a01152c80082 20d222320404 e0824200e201 c094268b00c0 40a620140415 400c26102808`
  .trim().split(/\s+/).map(hex => Array.from({ length: 48 }, (_, i) => (parseInt(hex.slice((i >> 3) * 2, (i >> 3) * 2 + 2), 16) >> (7 - (i & 7))) & 1));
const IP = [58, 50, 42, 34, 26, 18, 10, 2, 60, 52, 44, 36, 28, 20, 12, 4, 62, 54, 46, 38, 30, 22, 14, 6, 64, 56, 48, 40, 32, 24, 16, 8, 57, 49, 41, 33, 25, 17, 9, 1, 59, 51, 43, 35, 27, 19, 11, 3, 61, 53, 45, 37, 29, 21, 13, 5, 63, 55, 47, 39, 31, 23, 15, 7];
const FP = []; IP.forEach((value, index) => { FP[value - 1] = index + 1; });
const E = [32, 1, 2, 3, 4, 5, 4, 5, 6, 7, 8, 9, 8, 9, 10, 11, 12, 13, 12, 13, 14, 15, 16, 17, 16, 17, 18, 19, 20, 21, 20, 21, 22, 23, 24, 25, 24, 25, 26, 27, 28, 29, 28, 29, 30, 31, 32, 1];
const P = [16, 7, 20, 21, 29, 12, 28, 17, 1, 15, 23, 26, 5, 18, 31, 10, 2, 8, 24, 14, 32, 27, 3, 9, 19, 13, 30, 6, 22, 11, 4, 25];
const S = `14 4 13 1 2 15 11 8 3 10 6 12 5 9 0 7 0 15 7 4 14 2 13 1 10 6 12 11 9 5 3 8 4 1 14 8 13 6 2 11 15 12 9 7 3 10 5 0 15 12 8 2 4 9 1 7 5 11 3 14 10 0 6 13
15 1 8 14 6 11 3 4 9 7 2 13 12 0 5 10 3 13 4 7 15 2 8 15 12 0 1 10 6 9 11 5 0 14 7 11 10 4 13 1 5 8 12 6 9 3 2 15 13 8 10 1 3 15 4 2 11 6 7 12 0 5 14 9
10 0 9 14 6 3 15 5 1 13 12 7 11 4 2 8 13 7 0 9 3 4 6 10 2 8 5 14 12 11 15 1 13 6 4 9 8 15 3 0 11 1 2 12 5 10 14 7 1 10 13 0 6 9 8 7 4 15 14 3 11 5 2 12
7 13 14 3 0 6 9 10 1 2 8 5 11 12 4 15 13 8 11 5 6 15 0 3 4 7 2 12 1 10 14 9 10 6 9 0 12 11 7 13 15 1 3 14 5 2 8 4 3 15 0 6 10 10 13 8 9 4 5 11 12 7 2 14
2 12 4 1 7 10 11 6 8 5 3 15 13 0 14 9 14 11 2 12 4 7 13 1 5 0 15 10 3 9 8 6 4 2 1 11 10 13 7 8 15 9 12 5 6 3 0 14 11 8 12 7 1 14 2 13 6 15 0 9 10 4 5 3
12 1 10 15 9 2 6 8 0 13 3 4 14 7 5 11 10 15 4 2 7 12 9 5 6 1 13 14 0 11 3 8 9 14 15 5 2 8 12 3 7 0 4 10 1 13 11 6 4 3 2 12 9 5 15 10 11 14 1 7 6 0 8 13
4 11 2 14 15 0 8 13 3 12 9 7 5 10 6 1 13 0 11 7 4 9 1 10 14 3 5 12 2 15 8 6 1 4 11 13 12 3 7 14 10 15 6 8 0 5 9 2 6 11 13 8 1 4 10 7 9 5 0 15 14 2 3 12
13 2 8 4 6 15 11 1 10 9 3 14 5 0 12 7 1 15 13 8 10 3 7 4 12 5 6 11 0 14 9 2 7 11 4 1 9 12 14 2 0 6 10 13 15 3 5 8 2 1 14 7 4 10 8 13 15 12 9 0 3 5 6 11`
  .split('\n').map(row => row.trim().split(/\s+/).map(Number)); // S2[23] = 15 and S4[53] = 10 are QQ's

function des(bits, keys) {
  const x = IP.map(p => bits[p - 1]);
  let left = x.slice(0, 32), right = x.slice(32);
  for (const key of keys) {
    const mixed = E.map((p, i) => right[p - 1] ^ key[i]), out = [];
    for (let s = 0; s < 8; s++) {
      const b = mixed.slice(s * 6, s * 6 + 6);
      const value = S[s][(b[0] * 2 + b[5]) * 16 + b[1] * 8 + b[2] * 4 + b[3] * 2 + b[4]];
      out.push((value >> 3) & 1, (value >> 2) & 1, (value >> 1) & 1, value & 1);
    }
    const next = P.map((p, i) => left[i] ^ out[p - 1]);
    left = right; right = next;
  }
  const joined = right.concat(left);
  return FP.map(p => joined[p - 1]);
}

const ORDER = [3, 2, 1, 0, 7, 6, 5, 4]; // little-endian halves
export function decryptQrc(hex) {
  const data = Buffer.from(hex, 'hex'), out = Buffer.alloc(data.length - (data.length % 8));
  for (let offset = 0; offset < out.length; offset += 8) {
    let bits = Array.from({ length: 64 }, (_, i) => (data[offset + ORDER[i >> 3]] >> (7 - (i & 7))) & 1);
    for (let stage = 0; stage < 3; stage++) bits = des(bits, ROUND_KEYS.slice(stage * 16, stage * 16 + 16));
    for (let i = 0; i < 8; i++) out[offset + ORDER[i]] = bits.slice(i * 8, i * 8 + 8).reduce((byte, bit) => byte * 2 + bit, 0);
  }
  return inflateSync(out).toString('utf8');
}

// ---- QRC parsing ----------------------------------------------------------
const decodeXml = text => text.replace(/&apos;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const credit = /^(?:(?:lyrics|music|composed|written|produced|arranged|mixed|mastered|producer|composer|lyricist|recording)\b.*[:：]|.*(?:词|曲|编曲|制作|监制|混音|母带)\s*[:：])/i;

// Lines look like `[start,duration]word(start,duration) (start,duration)word(…)…`:
// each piece's text comes before its timing, and spaces are pieces of their own.
export function parseQrc(qrc, title = '') {
  const content = decodeXml(qrc.match(/LyricContent="([\s\S]*?)"\s*\/>/)?.[1] || qrc);
  const lines = [], words = [];
  for (const raw of content.split(/\r?\n/)) {
    if (!/^\[\d+,\d+\]/.test(raw)) continue;
    const lineWords = [];
    let current = null;
    const tokens = raw.replace(/^\[\d+,\d+\]/, '').split(/\((\d+),\d+\)/); // text, start, text, start, …
    for (let index = 0; index + 1 < tokens.length; index += 2) {
      const text = tokens[index], at = tokens[index + 1];
      if (!text.trim()) { current = null; continue; }
      const parts = text.split(/(\s+)/);
      parts.forEach((part, index) => {
        if (!part) return;
        if (/^\s+$/.test(part)) { current = null; return; }
        if (current && index === 0) current.text += part;
        else { current = { text: part, at: Number(at) }; lineWords.push(current); }
      });
      if (/\s$/.test(text)) current = null;
    }
    const text = lineWords.map(word => word.text).join(' ');
    if (!lineWords.length || credit.test(text) || /^[^:：]{1,40}[:：]$/.test(text)) continue; // credits, speaker tags
    if (!lines.length && title && norm(text).startsWith(norm(title)) && / - /.test(text)) continue; // "Title - Artist" header
    lines.push({ at: lineWords[0].at, text });
    words.push(...lineWords);
  }
  lines.sort((a, b) => a.at - b.at);
  words.sort((a, b) => a.at - b.at);
  return { timedLines: lines, timedWords: words };
}

// ---- Lookup ---------------------------------------------------------------
const headers = { 'User-Agent': 'Mozilla/5.0', Referer: 'https://y.qq.com/' };
const plainTitle = text => norm(String(text || '').replace(/[(\[][^)\]]*\bexplicit\b[^)\]]*[)\]]|\s-\s*explicit\b/gi, ''));

async function lyricHex(songId) {
  const response = await fetch('https://u.y.qq.com/cgi-bin/musicu.fcg', {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      comm: { ct: 11, cv: 13020508, v: 13020508, tmeAppID: 'qqmusic', format: 'json', uin: '0' },
      req: { module: 'music.musichallSong.PlayLyricInfo', method: 'GetPlayLyricInfo', param: { songID: songId, crypt: 1, qrc: 1, qrc_t: 0, lrc_t: 0, trans: 0, roma: 0, type: 0 } }
    })
  });
  if (!response.ok) throw new Error(`QQ Music returned ${response.status}`);
  const data = (await response.json()).req?.data;
  return data?.qrc_t && data.lyric ? data.lyric : null;
}

const results = new Map();
export async function qqLyrics(artist, title, durationMs) {
  if (!title || !(durationMs > 0)) return null;
  const key = `${norm(artist)}\u0000${norm(title)}\u0000${Math.round(durationMs / 1000)}`;
  if (results.has(key)) return results.get(key);
  const promise = (async () => {
    const wanted = new Set(splitArtists(artist));
    // Search is keyword-based and long artist lists derail it: query the title
    // with the first artist, then the title alone.
    const songs = [];
    for (const query of [`${title} ${[...wanted][0] || ''}`.trim(), title]) {
      const response = await fetch(`https://c.y.qq.com/soso/fcgi-bin/client_search_cp?format=json&p=1&n=10&w=${encodeURIComponent(query)}`, { headers });
      if (!response.ok) throw new Error(`QQ Music search returned ${response.status}`);
      songs.push(...((await response.json()).data?.song?.list || []).filter(song => !songs.some(known => known.songid === song.songid)));
      if (query === title) break;
    }
    const candidates = songs.filter(song => plainTitle(song.songname) === plainTitle(title) &&
      Math.abs(song.interval * 1000 - durationMs) <= 2500 &&
      (!wanted.size || song.singer?.some(person => splitArtists(person.name).some(name => wanted.has(name)))));
    for (const song of candidates) {
      const hex = await lyricHex(song.songid);
      if (!hex) continue;
      const timed = parseQrc(decryptQrc(hex), title);
      if (timed.timedWords.length < 8 || timed.timedWords.at(-1).at > durationMs + 1000) continue;
      return { ...timed, qqId: song.songid };
    }
    return null;
  })().catch(error => { console.warn('Could not load QQ Music word timings:', error.message); results.delete(key); return null; });
  results.set(key, promise);
  return promise;
}
