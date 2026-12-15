import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { extname, join, normalize } from 'node:path';

const port = Number(process.env.PORT || 8787);
const root = join(process.cwd(), 'public');
const clients = new Set();
const cache = new Map();
let state = { activeDeck: 'A', decks: { A: null, B: null }, updatedAt: Date.now() };

const demoTracks = [
  { artist: 'Daft Punk', title: 'One More Time', durationMs: 320000, positionMs: 53000, tempo: 1, playing: true, deck: 'A' },
  { artist: 'Robyn', title: 'Dancing On My Own', durationMs: 287000, positionMs: 18000, tempo: 1.04, playing: true, deck: 'B' }
];
if (process.env.GEIST_DEMO) {
  state = { activeDeck: 'A', decks: { A: demoTracks[0], B: demoTracks[1] }, updatedAt: Date.now() };
  setInterval(() => { const now = Date.now(), elapsed = now - state.updatedAt; for (const deck of Object.values(state.decks)) if (deck?.playing) deck.positionMs += elapsed * deck.tempo; state.updatedAt = now; broadcast(); }, 1000);
}

function broadcast() {
  const body = `event: state\ndata: ${JSON.stringify(state)}\n\n`;
  for (const res of clients) res.write(body);
}
function sendJson(res, code, value) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
}
async function lyrics(artist, title) {
  const key = `${artist}\u0000${title}`.toLowerCase();
  if (cache.has(key)) return cache.get(key);
  const url = new URL('https://lrclib.net/api/get');
  url.searchParams.set('artist_name', artist);
  url.searchParams.set('track_name', title);
  const response = await fetch(url, { headers: { 'User-Agent': 'GEIST-Lyrics/0.1 (local DJ display)' } });
  if (!response.ok) throw new Error(`LRCLIB returned ${response.status}`);
  const item = await response.json();
  const result = { syncedLyrics: item.syncedLyrics || null, plainLyrics: item.plainLyrics || null, source: 'LRCLIB' };
  cache.set(key, result);
  return result;
}
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  if (req.method === 'GET' && url.pathname === '/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    clients.add(res); res.write(`event: state\ndata: ${JSON.stringify(state)}\n\n`);
    req.on('close', () => clients.delete(res)); return;
  }
  if (req.method === 'GET' && url.pathname === '/api/health') return sendJson(res, 200, { ok: true, mode: process.env.GEIST_DEMO ? 'demo' : 'bridge', stateAgeMs: Date.now() - state.updatedAt });
  if (req.method === 'GET' && url.pathname === '/api/lyrics') {
    const artist = url.searchParams.get('artist'), title = url.searchParams.get('title');
    if (!artist || !title) return sendJson(res, 400, { error: 'artist and title are required' });
    try { return sendJson(res, 200, await lyrics(artist, title)); } catch (error) { return sendJson(res, 502, { error: error.message }); }
  }
  if (req.method === 'POST' && url.pathname === '/api/state') {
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
server.listen(port, '127.0.0.1', () => console.log(`GΞIST Lyrics: http://127.0.0.1:${port}`));
