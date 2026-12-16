// Pixel wall and mosaic lightning, drawn on one canvas of square pixels.
// Pixel wall: the whole screen is an LED grid. Lyrics are rasterized into that grid, so letters are made of lit pixels.
// Mosaic lightning: panels of pixels (TILE x TILE) light up in bolts, bursts and sweeps on the beat, then fade.
// Uses the deck clock and beat grid from app.js (state, deckTime, gridFor, lastBeat, baseBpm, strobe, el).
(() => {
  const body = document.body, stage = document.querySelector('#stage'), note = document.querySelector('#mosaic-note');
  const canvas = document.createElement('canvas'), ctx = canvas.getContext('2d');
  canvas.className = 'pixel-wall'; canvas.setAttribute('aria-hidden', 'true'); stage.prepend(canvas);
  const grid = document.createElement('canvas'), gctx = grid.getContext('2d');
  const text = document.createElement('canvas'), tctx = text.getContext('2d', { willReadFrequently: true });
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const TILE = 7; // 6 lit pixels plus a dark seam between panels
  const palette = [[255, 20, 56], [255, 42, 110], [255, 63, 182], [210, 77, 255], [138, 91, 255], [79, 99, 255]];
  const sweepStops = [[91, 107, 255], [180, 92, 255], [255, 63, 174], [255, 42, 70], [125, 92, 255]];
  const BASE = 17; // unlit pixel level on the pixel wall

  let size = 9, colorMode = 'sweep', pixelOn = false;
  let dpr = 1, W = 0, H = 0, cols = 0, rows = 0, tcols = 0, trows = 0, image, noise, gapPattern;
  let mainMask, nextMask, halo, textKey = '', tileLevel, tileColor;
  let radius = new Float32Array(0), angle = new Float32Array(0);
  let embers = new Float32Array(0), particles = [], emberUntil = 0, breakBeats = 0, ccols = 0, crows = 0;
  let tiles = new Map(), sparks = [], lastKey = null, lastNow = 0, drawn = false, message = '', accent = [255, 255, 255], accentAt = 0;

  function resize() {
    dpr = Math.min(2, Math.round(devicePixelRatio || 1));
    const s = size * dpr;
    W = Math.round(innerWidth * dpr); H = Math.round(innerHeight * dpr);
    canvas.width = W; canvas.height = H;
    cols = Math.ceil(W / s); rows = Math.ceil(H / s); tcols = Math.ceil(cols / TILE); trows = Math.ceil(rows / TILE);
    grid.width = text.width = cols; grid.height = text.height = rows;
    image = gctx.createImageData(cols, rows);
    noise = new Float32Array(cols * rows).map(() => .72 + Math.random() * .28);
    mainMask = new Uint8Array(cols * rows); nextMask = new Uint8Array(cols * rows); halo = new Uint8Array(cols * rows);
    tileLevel = new Float32Array(tcols * trows); tileColor = new Uint8Array(tcols * trows);
    radius = new Float32Array(cols * rows); angle = new Float32Array(cols * rows);
    for (let y = 0; y < rows; y++) for (let x = 0; x < cols; x++) { const u = (x - cols / 2) / (rows / 2), v = (y - rows / 2) / (rows / 2); radius[y * cols + x] = Math.hypot(u, v); angle[y * cols + x] = Math.atan2(v, u); }
    // Seam between neighbouring pixels: erased each frame so every pixel reads as a separate square.
    const pc = document.createElement('canvas'), p = pc.getContext('2d'), gap = Math.max(1, Math.round(s * .16));
    pc.width = pc.height = s; p.fillRect(s - gap, 0, gap, s); p.fillRect(0, s - gap, s, gap);
    gapPattern = ctx.createPattern(pc, 'repeat');
    textKey = ''; tiles.clear(); sparks = []; ccols = Math.ceil(cols / BLOCK); crows = Math.ceil(rows / BLOCK); embers = new Float32Array(ccols * crows * 3); particles = []; waves = []; spokes = [];
  }

  // ---- Lyrics rasterized into the grid ----
  function source() {
    if (body.dataset.silent === 'on') return null; // no one is singing: lyrics are off screen (instrumental.js)
    const lyrics = el.lyrics, density = body.dataset.density || '';
    if (density.startsWith('word') || density.startsWith('phrase')) {
      const word = lyrics.querySelector('.word-display .word-main');
      if (word?.textContent.trim()) return { main: word, scale: density.startsWith('phrase') ? .17 : .3 };
    } else {
      const current = lyrics.querySelector('.line.current');
      if (current?.textContent.trim()) return { main: current, next: density === 'one' ? null : lyrics.querySelector('.line.next'), scale: .15 };
    }
    const notice = lyrics.querySelector('.notice');
    return notice ? { main: notice, scale: .06 } : null;
  }
  function styled(node) {
    const style = getComputedStyle(node), raw = node.textContent.replace(/\s+/g, ' ').trim();
    return { text: style.textTransform === 'uppercase' ? raw.toUpperCase() : raw, font: `${style.fontStyle} ${style.fontWeight} PX ${style.fontFamily}` };
  }
  // Small text needs extra tracking or neighbouring letters fuse into one blob of pixels.
  function setFont(font, px) { tctx.font = font.replace('PX', `${px}px`); if ('letterSpacing' in tctx) tctx.letterSpacing = `${Math.max(1, px * .07).toFixed(1)}px`; }
  function wrap(words, font, px, max) {
    setFont(font, px);
    const lines = []; let line = '';
    for (const word of words) { const test = line ? `${line} ${word}` : word; if (line && tctx.measureText(test).width > max) { lines.push(line); line = word; } else line = test; }
    if (line) lines.push(line);
    return lines;
  }
  function block(info, px, max, maxLines, maxH = Infinity) {
    const words = info.text.split(' ');
    for (let i = 0; i < 30; i++) {
      const lines = wrap(words, info.font, px, max);
      setFont(info.font, px);
      if (lines.length <= maxLines && lines.length * px * 1.12 <= maxH && lines.every(l => tctx.measureText(l).width <= max) || px < 6) return { lines, px, font: info.font };
      px *= .9;
    }
    return { lines: [info.text], px, font: info.font };
  }
  function rasterize() {
    const src = source(), main = src && styled(src.main), next = src?.next?.textContent.trim() ? styled(src.next) : null;
    const lyricSize = parseFloat(body.style.getPropertyValue('--lyric-size')) || 1;
    const key = [cols, rows, lyricSize, main?.text, main?.font, next?.text, src?.scale].join('\u0000');
    if (key === textKey) return;
    textKey = key;
    mainMask.fill(0); nextMask.fill(0); halo.fill(0);
    if (!main?.text) return;
    tctx.clearRect(0, 0, cols, rows); tctx.textAlign = 'center'; tctx.textBaseline = 'middle';
    const max = cols * .92;
    const a = block(main, Math.max(7, rows * src.scale * lyricSize), max, 3, rows * .8); // never taller than the wall
    const b = next ? block(next, Math.max(9, a.px * .62), max, 2) : null;
    const lineH = px => px * 1.12;
    const aH = a.lines.length * lineH(a.px);
    let y = rows / 2 - aH / 2 + lineH(a.px) / 2;
    tctx.fillStyle = '#f00'; setFont(a.font, a.px);
    for (const line of a.lines) { tctx.fillText(line, cols / 2, Math.round(y)); y += lineH(a.px); }
    if (b) {
      y += lineH(b.px) * .35; tctx.globalCompositeOperation = 'lighter'; tctx.fillStyle = '#0f0'; setFont(b.font, b.px);
      for (const line of b.lines) { tctx.fillText(line, cols / 2, Math.round(y)); y += lineH(b.px); }
      tctx.globalCompositeOperation = 'source-over';
    }
    const data = tctx.getImageData(0, 0, cols, rows).data;
    for (let i = 0; i < cols * rows; i++) { mainMask[i] = data[i * 4] > 115; nextMask[i] = data[i * 4 + 1] > 140; }
    // Faint halo of pixels around the letters, like light spilling on an LED panel.
    for (let y = 1; y < rows - 1; y++) for (let x = 1; x < cols - 1; x++) {
      const i = y * cols + x;
      if (!mainMask[i] && (mainMask[i - 1] || mainMask[i + 1] || mainMask[i - cols] || mainMask[i + cols])) halo[i] = 1;
    }
  }
  function sweepColor(x, t, out) {
    let p = ((x / cols) * .9 + t) % 1; if (p < 0) p += 1;
    const f = p * sweepStops.length, i = Math.floor(f), k = f - i, c0 = sweepStops[i], c1 = sweepStops[(i + 1) % sweepStops.length];
    out[0] = c0[0] + (c1[0] - c0[0]) * k; out[1] = c0[1] + (c1[1] - c0[1]) * k; out[2] = c0[2] + (c1[2] - c0[2]) * k;
  }
  function readAccent(now) {
    if (now - accentAt < 500) return; accentAt = now;
    const probe = document.createElement('canvas').getContext('2d');
    probe.fillStyle = getComputedStyle(body).getPropertyValue('--accent').trim() || '#fff'; probe.fillRect(0, 0, 1, 1);
    accent = [...probe.getImageData(0, 0, 1, 1).data.slice(0, 3)];
  }

  // ---- Mosaic lightning on panels of pixels ----
  const rand = n => Math.floor(Math.random() * n);
  const shade = base => (base + (Math.random() < .3 ? (Math.random() < .5 ? -1 : 1) : 0) + palette.length) % palette.length;
  function brightness(cell, now) {
    const t = now - cell.start;
    if (t < 0) return 0;
    return t < 45 ? cell.level * t / 45 : cell.level * Math.exp(-(t - 45) / cell.decay);
  }
  function light(x, y, delay, base, level, now) {
    if (x < 0 || y < 0 || x >= tcols || y >= trows) return;
    const key = y * tcols + x, old = tiles.get(key);
    if (old && brightness(old, now + delay) >= level) return;
    tiles.set(key, { start: now + delay, level, color: shade(base), decay: 240 + Math.random() * 180 });
  }
  function bolt(level, base, now, from, steps, delay = 0, depth = 0) {
    const horizontal = from ? from.horizontal : Math.random() < .6;
    const along = horizontal ? tcols : trows, across = horizontal ? trows : tcols;
    let a = from ? from.a : 0, b = from ? from.b : rand(across), dir = from ? from.dir : (Math.random() < .5 ? 1 : -1);
    if (!from && dir < 0) a = along - 1;
    const at = () => light(horizontal ? a : b, horizontal ? b : a, delay, base, level, now);
    for (let i = 0; i < (steps ?? along + 2) && a >= 0 && a < along; i++) {
      at();
      const r = Math.random();
      if (r < .28) { b += Math.random() < .5 ? 1 : -1; at(); } else if (r < .4) b += Math.random() < .5 ? 1 : -1;
      b = Math.max(0, Math.min(across - 1, b));
      if (depth < 2 && Math.random() < .1) bolt(level * .7, shade(base), now, { horizontal, a, b: b + (Math.random() < .5 ? 1 : -1), dir }, 2 + rand(4), delay, depth + 1);
      a += dir; delay += 14;
    }
  }
  function burst(level, base, now, radius) {
    const cx = rand(tcols), cy = Math.round(trows * (.25 + Math.random() * .5));
    for (let y = cy - radius; y <= cy + radius; y++) for (let x = cx - radius - 1; x <= cx + radius + 1; x++) {
      const d = Math.hypot((x - cx) * .8, y - cy);
      if (d <= radius && Math.random() < 1 - d / radius * .55) light(x, y, d * 35, base, level * (1 - d / radius * .3), now);
    }
  }
  function sweep(level, base, now) {
    const height = 2 + rand(2), top = Math.max(0, Math.round(trows * (.2 + Math.random() * .6)) - 1), dir = Math.random() < .5;
    for (let x = 0; x < tcols; x++) for (let y = top; y < top + height; y++)
      if (Math.random() < .75) light(dir ? x : tcols - 1 - x, y, x * 18, base, level, now);
  }
  function onBeat(beat, now) {
    const base = rand(palette.length);
    if (beat === 1) {
      const r = Math.random();
      if (r < .45) { bolt(1, base, now); if (Math.random() < .5) bolt(.85, shade(base), now); }
      else if (r < .75) burst(1, base, now, 2 + rand(2));
      else sweep(.95, base, now);
    } else if (Math.random() < .6) bolt(.7, base, now, null, 3 + rand(5));
    else burst(.65, base, now, 1 + rand(2));
  }
  // ---- Instrumental-break animations ----
  // Three chunky animations, all bursting from the middle of the screen outward on every beat:
  // blob (a swelling blob), rings (shockwaves) and spokes (a rotating sunburst).
  // A break switches to a different one every SWITCH_BEATS beats, so a break of more than 2 bars shows at least two.
  // Everything is drawn on a coarse grid of BLOCK x BLOCK LED pixels into a glow buffer that fades, which leaves trails.
  const BLOCK = 3, ANIMATIONS = ['blob', 'rings', 'spokes'], SWITCH_BEATS = 8;
  const fireColors = [...palette, [0, 230, 255], [255, 190, 60], [110, 255, 150], [255, 255, 255]];
  const pick = () => fireColors[rand(fireColors.length)], TAU = Math.PI * 2, WHITE = [255, 255, 255];
  const reach = () => Math.hypot(ccols, crows) / 2; // centre to corner, in blocks
  const easeOut = p => 1 - (1 - p) ** 2;
  let waves = [], spokes = [], breakAnim = null, spokeTurn = 0;
  function middle(spread) { return [ccols * (.5 + (Math.random() - .5) * spread), crows * (.5 + (Math.random() - .5) * spread)]; }
  function deposit(x, y, c, v) {
    const xi = x | 0, yi = y | 0;
    if (xi < 0 || yi < 0 || xi >= ccols || yi >= crows) return;
    const o = (yi * ccols + xi) * 3;
    embers[o] = Math.min(420, embers[o] + c[0] * v); embers[o + 1] = Math.min(420, embers[o + 1] + c[1] * v); embers[o + 2] = Math.min(420, embers[o + 2] + c[2] * v);
    emberUntil = lastNow + 1500;
  }
  // Like deposit, but raises a block to a level instead of adding, so sweeping fronts can't saturate the screen.
  function glow(x, y, c, v) {
    const xi = x | 0, yi = y | 0;
    if (xi < 0 || yi < 0 || xi >= ccols || yi >= crows) return;
    const o = (yi * ccols + xi) * 3;
    embers[o] = Math.max(embers[o], c[0] * v); embers[o + 1] = Math.max(embers[o + 1], c[1] * v); embers[o + 2] = Math.max(embers[o + 2], c[2] * v);
    emberUntil = lastNow + 1500;
  }
  function flash(x, y, c, radius) {
    for (let dy = -radius; dy <= radius; dy++) for (let dx = -radius; dx <= radius; dx++) {
      const d = Math.hypot(dx, dy); if (d <= radius + .3) deposit(x + dx, y + dy, c, 1.6 * (1 - d / (radius + 1)));
    }
  }
  // Blob: a solid chunky blob with a wobbly edge swells out from the middle, brightest at its rim, fading as it grows.
  function blob(big) {
    const [x, y] = middle(.25), c = pick();
    waves.push({ kind: 'blob', x, y, c, start: lastNow, dur: big ? 800 : 650, size: big ? 1 : .7, wobble: [Math.random() * TAU, Math.random() * TAU, Math.random() * TAU] });
    flash(x, y, WHITE, big ? 2 : 1);
  }
  // Rings: a thick round or square shockwave out to the screen edges.
  function ring(big) {
    const [x, y] = middle(.12), c = pick();
    waves.push({ x, y, c, start: lastNow, dur: big ? 950 : 750, width: big ? 1.4 : 1, square: Math.random() < .5 });
    flash(x, y, c, big ? 2 : 1);
  }
  // Spokes: rays fire from the centre to the edges; the sunburst turns a step each beat.
  function spoke(big) {
    spokeTurn += TAU / 36;
    spokes.push({ x: ccols / 2, y: crows / 2, c: pick(), start: lastNow, dur: 650, count: big ? 14 : 10, turn: spokeTurn, width: big ? 1 : .75 });
    flash(ccols / 2, crows / 2, WHITE, big ? 2 : 1);
  }
  function breakBeat(beat) {
    if (breakBeats % SWITCH_BEATS === 0) { const others = ANIMATIONS.filter(a => a !== breakAnim); breakAnim = others[rand(others.length)]; }
    breakBeats++;
    const big = beat === 1;
    if (breakAnim === 'blob') blob(big); else if (breakAnim === 'rings') ring(big); else spoke(big);
  }
  function stepBreak(dt, now) {
    if (now < emberUntil) { const fade = Math.exp(-dt / 160); for (let i = 0; i < embers.length; i++) embers[i] *= fade; }
    particles = particles.filter(p => {
      p.age += dt;
      const x0 = p.x, y0 = p.y, keep = Math.exp(-dt / p.drag);
      p.x += p.vx * dt; p.y += p.vy * dt; p.vx *= keep; p.vy *= keep;
      const k = p.age / p.life, v = .9 * Math.max(0, 1 - k) ** 1.3, steps = Math.max(1, Math.ceil(Math.hypot(p.x - x0, p.y - y0)));
      for (let s = 1; s <= steps; s++) deposit(x0 + (p.x - x0) * s / steps, y0 + (p.y - y0) * s / steps, p.c, v);
      return k < 1 && p.x > -5 && p.y > -5 && p.x < ccols + 5 && p.y < crows + 5;
    });
    waves = waves.filter(w => {
      const p = (now - w.start) / w.dur; if (p >= 1) return false;
      if (w.kind === 'blob') {
        const R = reach() * w.size * easeOut(p), [a, b, c] = w.wobble;
        for (let y = 0; y < crows; y++) for (let x = 0; x < ccols; x++) {
          const dx = x + .5 - w.x, dy = y + .5 - w.y, d = Math.hypot(dx, dy), ang = Math.atan2(dy, dx);
          const edge = R * (1 + .13 * Math.sin(3 * ang + a + p * 2) + .08 * Math.sin(5 * ang + b - p * 3) + .05 * Math.sin(2 * ang + c));
          if (d < edge) glow(x, y, w.c, (1 - p) * (.35 + .65 * (d / edge) ** 2));
        }
        return true;
      }
      const R = reach() * 1.1 * easeOut(p), v = 1 - p * .4;
      for (let y = 0; y < crows; y++) for (let x = 0; x < ccols; x++) {
        const dx = x + .5 - w.x, dy = y + .5 - w.y, d = w.square ? Math.max(Math.abs(dx), Math.abs(dy)) : Math.hypot(dx, dy);
        if (Math.abs(d - R) < w.width) glow(x, y, w.c, v);
      }
      return true;
    });
    spokes = spokes.filter(sp => {
      const p = (now - sp.start) / sp.dur; if (p >= 1) return false;
      const R = reach() * 1.15 * easeOut(p), gap = TAU / sp.count, v = 1 - p * .4;
      for (let y = 0; y < crows; y++) for (let x = 0; x < ccols; x++) {
        const dx = x + .5 - sp.x, dy = y + .5 - sp.y, d = Math.hypot(dx, dy);
        if (d > R || d < R - 4) continue;
        const m = (((Math.atan2(dy, dx) - sp.turn) % gap) + gap) % gap;
        if (Math.min(m, gap - m) * d < sp.width) glow(x, y, sp.c, v);
      }
      return true;
    });
  }
  // The beat clock runs for the Mosaic lightning party effect and during drops (instrumental.js sets data-drop).
  const dropOn = () => body.dataset.drop === 'on';
  const mosaicOn = () => body.dataset.effects === 'mosaic' || dropOn();
  const BEHIND_LYRICS = .35; // drop animation brightness while lyrics are on screen
  function status(textValue) { if (textValue !== message) { message = textValue; note.textContent = textValue; } }
  function beatClock(now, dt) {
    if (!dropOn()) breakBeats = 0;
    if (!mosaicOn()) { lastKey = null; return; }
    if (reduced.matches) { status('Off: reduced motion is enabled on this device.'); lastKey = null; return; }
    const name = state?.activeDeck, track = state?.decks?.[name];
    if (!(state && Date.now() - state.updatedAt <= 3000 && track?.playing && track.bpm > 0)) { status('Waiting for a playing deck.'); lastKey = null; return; }
    const beats = gridFor(track), bpm = baseBpm(track);
    const t = deckTime(name, track) - strobe.offsetMs * (track.tempo || 1);
    let key, beat;
    if (beats.beats?.length && t >= beats.beats[0].at) { key = lastBeat(beats.beats, t); beat = beats.beats[key].beat; status('Pulses on the Rekordbox beat grid.'); }
    else { const i = Math.floor(t / (60000 / bpm)); key = `bpm${i}`; beat = ((i % 4) + 4) % 4 + 1; status(beats.beats === null ? 'Finding beat grid… timing estimated from BPM.' : 'No analysed beat grid found; timing estimated from BPM.'); }
    if (key !== lastKey) { if (lastKey !== null) { if (dropOn()) breakBeat(beat); else onBeat(beat, now); } lastKey = key; }
    if (Math.random() < dt / 1000 * 14) sparks.push({ i: rand(cols * rows), born: now });
  }

  // ---- Pixel hypnotic backgrounds ----
  // In pixel mode the Hypnotic background is computed per LED pixel instead of the CSS layers.
  // Each mode mirrors its CSS counterpart's colours and motion; --trance-speed scales time.
  const hex = h => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
  const C = Object.fromEntries(Object.entries({ pink: '#ff2fd2', cyan: '#00e5ff', violet: '#7a2fff', green: '#00ffa6', lime: '#39ff14', orange: '#ff7a00', yellow: '#ffe600', blue: '#5a1aff', rose: '#ff2f8e', sky: '#00d9ff', night: '#1a0640', deep: '#0a0320', tcyan: '#00f0ff', purple: '#6a00ff', fuchsia: '#ff2fa0', red: '#ff3d00', magenta: '#ff0080', amber: '#ffb300', ember: '#ff5e00' }).map(([k, v]) => [k, hex(v)]));
  const bands = { spiral: [C.rose, C.blue, C.sky, C.night], tunnel: [C.deep, C.tcyan, C.purple, C.pink], kaleido: [C.pink, C.yellow, C.cyan, C.violet, C.lime] };
  const plasmaStops = [C.pink, C.cyan, C.violet, C.lime, C.orange];
  const liquidBlobs = [C.pink, C.sky, C.violet, C.green], lavaBlobs = [[-.9, C.red, 5], [.25, C.magenta, 2.8], [1.2, C.amber, 4.5], [-.2, C.ember, 2.4]];
  const fract = x => x - Math.floor(x);
  function ramp(stops, p, out) {
    p = fract(p); const f = p * stops.length, i = f | 0, k = f - i, a = stops[i], b = stops[(i + 1) % stops.length];
    out[0] = a[0] + (b[0] - a[0]) * k; out[1] = a[1] + (b[1] - a[1]) * k; out[2] = a[2] + (b[2] - a[2]) * k;
  }
  function band(stops, p, out) { const c = stops[(fract(p) * stops.length) | 0]; out[0] = c[0]; out[1] = c[1]; out[2] = c[2]; }
  function add(out, c, w) { out[0] += c[0] * w; out[1] += c[1] * w; out[2] += c[2] * w; }
  // Fills out with the background colour of pixel (x, y) at time T (seconds, speed-scaled).
  function trancePixel(mode, x, y, i, T, out) {
    const rad = radius[i], ang = angle[i], u = (x - cols / 2) / (rows / 2), v = (y - rows / 2) / (rows / 2);
    out[0] = out[1] = out[2] = 0;
    switch (mode) {
      case 'liquid': for (let k = 0; k < 4; k++) { const cx = .9 * Math.sin(T * .3 + k * 1.7), cy = .6 * Math.cos(T * .37 + k * 2.3); add(out, liquidBlobs[k], Math.exp(-((u - cx) ** 2 + (v - cy) ** 2) / .3)); } break;
      case 'spiral': band(bands.spiral, ang / (Math.PI * 2) * 4 + rad * 1.2 - T * .25, out); break;
      case 'tunnel': band(bands.tunnel, Math.log(rad + .05) * 1.5 - T * .6, out); { const k = Math.min(1, rad * 1.5); out[0] *= k; out[1] *= k; out[2] *= k; } break;
      case 'aurora': { const g = (v + 1) / 2; out[0] = 2 + 15 * g; out[1] = 1 + 9 * g; out[2] = 10 + 43 * g;
        const curtains = [C.green, C.violet, C.fuchsia];
        for (let k = 0; k < 3; k++) { const xc = .5 * Math.sin(v * 1.5 + T * .5 + k * 2) + (k - 1) * .6; add(out, curtains[k], Math.exp(-((u - xc) ** 2) / .05) * (.45 + .3 * Math.sin(v * 3 + T + k))); } break; }
      case 'kaleido': { const seg = Math.PI / 4; let a = ((ang % seg) + seg) % seg; a = Math.min(a, seg - a);
        band(bands.kaleido, a * 4 + rad * .8 - T * .2, out); const k = .55 + .45 * Math.cos(rad * 10 - T * 2); out[0] *= k; out[1] *= k; out[2] *= k; break; }
      case 'plasma': ramp(plasmaStops, (Math.sin(u * 3 + T) + Math.sin(v * 3.4 - T * 1.2) + Math.sin((u + v) * 2.2 + T * .7) + Math.sin(rad * 4 - T * 1.5)) / 8 + .5, out); break;
      case 'lava': { const g = (v + 1) / 2; out[0] = 26 + 33 * g; out[1] = 0; out[2] = 16 + 8 * g;
        for (const [cx, c, period] of lavaBlobs) { const cy = 1.5 - fract(T / period + cx) * 3; add(out, c, Math.exp(-((u - cx) ** 2 + (v - cy) ** 2) / .18)); } break; }
      case 'ripple': { const k = 1 - Math.min(1, rad * .5); out[0] = 10 * k; out[1] = 22 * k; out[2] = 64 * k;
        add(out, C.cyan, .6 * Math.max(0, Math.sin(Math.hypot(u + .45, v + .2) * 12 - T * 4)));
        add(out, C.pink, .6 * Math.max(0, Math.sin(Math.hypot(u - .45, v - .2) * 12 - T * 4))); break; }
      case 'moire': { if (y % 4 === 0) { out[1] = 168; out[2] = 187; }
        const mx = cols / 2 + Math.sin(T * .3) * cols * .12, my = rows / 2 + Math.cos(T * .23) * rows * .1;
        if (fract(Math.hypot(x - mx, y - my) / 4) < .3) add(out, C.pink, 1); break; }
    }
  }
  // CSS hue-rotate matrix, so the pixel backgrounds cycle colour like the CSS layers do.
  function hueMatrix(deg) {
    const a = deg * Math.PI / 180, c = Math.cos(a), s = Math.sin(a);
    return [.213 + c * .787 - s * .213, .715 - c * .715 - s * .715, .072 - c * .072 + s * .928, .213 - c * .213 + s * .143, .715 + c * .285 + s * .14, .072 - c * .072 - s * .283, .213 - c * .213 - s * .787, .715 - c * .715 + s * .715, .072 + c * .928 + s * .072];
  }
  const hueCycled = new Set(['aurora', 'plasma', 'lava', 'ripple', 'moire']), BG_LEVEL = .5; // dimmed so lyric pixels stay readable

  // ---- Pixel strobe ----
  // In pixel mode the strobe lights the LED grid itself instead of the CSS overlay (app.js still decides when it flashes).
  let strobeKey = '', strobeRGB = [255, 255, 255];
  function strobeColor() {
    let value = body.style.getPropertyValue('--strobe-color').trim() || '#fff';
    if (value.includes('var(')) value = getComputedStyle(body).getPropertyValue('--accent').trim() || '#fff';
    if (value !== strobeKey) { strobeKey = value; const probe = document.createElement('canvas').getContext('2d'); probe.fillStyle = value; probe.fillRect(0, 0, 1, 1); strobeRGB = [...probe.getImageData(0, 0, 1, 1).data.slice(0, 3)]; }
    return strobeRGB;
  }

  // ---- Frame ----
  const color = [0, 0, 0];
  function frame(now) {
    requestAnimationFrame(frame);
    const dt = Math.min(100, now - lastNow); lastNow = now;
    pixelOn = body.dataset.pixel === 'on';
    beatClock(now, dt);
    if (!mosaicOn()) { tiles.clear(); sparks = []; }
    if (particles.length || waves.length || spokes.length || lastNow < emberUntil) stepBreak(dt, now);
    const glowing = lastNow < emberUntil, glowGain = body.dataset.break === 'on' ? 1 : BEHIND_LYRICS;
    if (!pixelOn && !tiles.size && !sparks.length && !glowing) { if (drawn) { ctx.clearRect(0, 0, W, H); drawn = false; } return; }
    drawn = true;
    if (pixelOn) { rasterize(); if (colorMode === 'accent') readAccent(now); }

    const strobeOn = pixelOn && body.dataset.effects === 'strobe' && body.classList.contains('strobe-flash') && !reduced.matches;
    const strobeInvert = strobeOn && body.classList.contains('strobe-invert');
    let sr = 0, sg = 0, sb = 0;
    if (strobeOn) { const c = strobeColor(), k = parseFloat(body.style.getPropertyValue('--strobe-intensity')) || .9; sr = c[0] * k; sg = c[1] * k; sb = c[2] * k; }

    // Hypnotic background and Pulse / Color flash, drawn in the grid when the pixel wall is on.
    const trance = pixelOn && body.dataset.trance && body.dataset.trance !== 'off' ? body.dataset.trance : null;
    const T = reduced.matches ? 0 : now / 1000 * (parseFloat(body.style.getPropertyValue('--trance-speed')) || 1);
    const hue = trance && hueCycled.has(trance) ? hueMatrix(T / 12 * 360) : null;
    let lyricGain = 1, haloGain = 1, flashMix = -1;
    if (pixelOn && !reduced.matches) {
      if (body.dataset.effects === 'pulse') { const p = (1 - Math.cos(now / 2400 * Math.PI * 2)) / 2; lyricGain = .85 + .4 * p; haloGain = 1 + 3 * p; }
      else if (body.dataset.effects === 'flash') { const p = (1 - Math.cos(now / 3000 * Math.PI * 2)) / 2; readAccent(now); flashMix = p; haloGain = 1 + 2.5 * p; }
    }
    const bg = [0, 0, 0];

    tileLevel.fill(0);
    for (const [key, cell] of tiles) {
      const b = brightness(cell, now);
      if (now > cell.start + 45 && b < .02) { tiles.delete(key); continue; }
      tileLevel[key] = Math.min(1, b); tileColor[key] = cell.color;
    }
    const lit = new Map();
    sparks = sparks.filter(s => now - s.born < 420);
    for (const s of sparks) lit.set(s.i, Math.sin((now - s.born) / 420 * Math.PI) * .9);

    const data = image.data, t = reduced.matches ? 0 : now / 9000;
    for (let y = 0; y < rows; y++) {
      const ty = (y / TILE) | 0, seamY = y % TILE === TILE - 1;
      for (let x = 0; x < cols; x++) {
        const i = y * cols + x, o = i * 4, n = noise[i];
        let r = 0, g = 0, b = 0;
        if (pixelOn) r = g = b = BASE * n;
        if (trance) {
          trancePixel(trance, x, y, i, T, bg);
          if (hue) { const [R, G, B] = bg; bg[0] = R * hue[0] + G * hue[1] + B * hue[2]; bg[1] = R * hue[3] + G * hue[4] + B * hue[5]; bg[2] = R * hue[6] + G * hue[7] + B * hue[8]; }
          // Darker band through the middle where the lyrics sit, like the CSS lyric backdrop.
          const k = BG_LEVEL * n * (.3 + .7 * Math.min(1, Math.abs(y - rows / 2) / (rows * .32))); r += Math.max(0, bg[0]) * k; g += Math.max(0, bg[1]) * k; b += Math.max(0, bg[2]) * k;
        }
        if (strobeOn) { r += sr * n; g += sg * n; b += sb * n; }
        if (!seamY && x % TILE !== TILE - 1) {
          const k = ty * tcols + ((x / TILE) | 0), level = tileLevel[k];
          if (level) { const c = palette[tileColor[k]], v = level * n; r += c[0] * v; g += c[1] * v; b += c[2] * v; }
        }
        if (pixelOn && (mainMask[i] || nextMask[i] || halo[i])) {
          if (colorMode === 'sweep') sweepColor(x, t, color); else if (colorMode === 'accent') { color[0] = accent[0]; color[1] = accent[1]; color[2] = accent[2]; } else color[0] = color[1] = color[2] = 255;
          // Color flash: white at the ends of the cycle, the theme accent in the middle (like party-flash).
          if (flashMix >= 0) for (let c = 0; c < 3; c++) color[c] = 255 + (accent[c] - 255) * flashMix;
          const v = mainMask[i] ? (.8 + n * .2) * lyricGain : nextMask[i] ? .32 * n : .13 * n * haloGain;
          if ((trance || glowing) && !mainMask[i]) { r *= .3; g *= .3; b *= .3; } // dark outline around letters on a busy background
          if (mainMask[i]) { if (strobeInvert) r = g = b = 0; else { r = color[0] * v; g = color[1] * v; b = color[2] * v; } } else { r += color[0] * v; g += color[1] * v; b += color[2] * v; }
        }
        if (glowing) { const e = (((y / BLOCK) | 0) * ccols + ((x / BLOCK) | 0)) * 3; r += embers[e] * glowGain; g += embers[e + 1] * glowGain; b += embers[e + 2] * glowGain; }
        const spark = lit.get(i);
        if (spark) { r += 255 * spark; g += 255 * spark; b += 255 * spark; }
        if (pixelOn) { data[o] = r; data[o + 1] = g; data[o + 2] = b; data[o + 3] = 255; }
        else { const a = Math.max(r, g, b); if (a > 0) { const k = 255 / a; data[o] = r * k; data[o + 1] = g * k; data[o + 2] = b * k; } data[o + 3] = a; }
      }
    }
    gctx.putImageData(image, 0, 0);
    ctx.globalCompositeOperation = 'source-over'; ctx.clearRect(0, 0, W, H); ctx.imageSmoothingEnabled = false;
    ctx.drawImage(grid, 0, 0, cols * size * dpr, rows * size * dpr);
    ctx.globalCompositeOperation = 'destination-out'; ctx.fillStyle = gapPattern; ctx.fillRect(0, 0, W, H);
    ctx.globalCompositeOperation = 'source-over';
  }

  // ---- Settings ----
  const pixelChoice = document.querySelector('#pixel-choice'), sizeSlider = document.querySelector('#pixel-size'), sizeValue = document.querySelector('#pixel-size-value'), colorChoice = document.querySelector('#pixel-color');
  const save = (k, v) => { try { localStorage.setItem(k, v); } catch {} }, load = (k, v) => { try { return localStorage.getItem(k) ?? v; } catch { return v; } };
  function setPixel(value) { if (value !== 'on') value = 'off'; pixelChoice.value = value; if (value === 'on') body.dataset.pixel = 'on'; else delete body.dataset.pixel; document.querySelector('#pixel-settings').hidden = value !== 'on'; textKey = ''; save('geist-pixel', value); }
  function setSize(value) { size = Math.max(4, Math.min(24, Math.round(Number(value)) || 9)); sizeSlider.value = size; sizeValue.textContent = `${size} px`; save('geist-pixel-size', size); resize(); }
  function setColor(value) { if (![...colorChoice.options].some(o => o.value === value)) value = 'sweep'; colorMode = colorChoice.value = value; accentAt = 0; save('geist-pixel-color', value); }
  pixelChoice.addEventListener('change', () => setPixel(pixelChoice.value));
  sizeSlider.addEventListener('input', () => setSize(sizeSlider.value));
  document.querySelector('#pixel-size-reset').addEventListener('click', () => setSize(9));
  colorChoice.addEventListener('change', () => setColor(colorChoice.value));
  addEventListener('resize', resize);
  setColor(load('geist-pixel-color', 'sweep')); setSize(load('geist-pixel-size', 9)); setPixel(load('geist-pixel', 'off'));
  requestAnimationFrame(frame);
})();
