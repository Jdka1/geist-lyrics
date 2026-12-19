// Pixel wall and mosaic lightning, drawn on one canvas of square pixels.
// Pixel wall: the whole screen is an LED grid. Lyrics are rasterized into that grid, so letters are made of lit pixels.
// Mosaic lightning: panels of pixels (TILE x TILE) light up in bolts, bursts and sweeps on the beat, then fade.
// Uses the deck clock and beat grid from app.js (state, beatTime, gridFor, lastBeat, baseBpm, strobe, el).
(() => {
  const body = document.body, stage = document.querySelector('#stage'), note = document.querySelector('#mosaic-note');
  const canvas = document.createElement('canvas'), ctx = canvas.getContext('2d');
  canvas.className = 'pixel-wall'; canvas.setAttribute('aria-hidden', 'true'); stage.prepend(canvas);
  const grid = document.createElement('canvas'), gctx = grid.getContext('2d');
  const text = document.createElement('canvas'), tctx = text.getContext('2d', { willReadFrequently: true });
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const TILE = 7; // 6 lit pixels plus a dark seam between panels
  // Moody palette: deep crimson, wine, plum, violet and indigo. No neon pastels, cyan, amber or green.
  const palette = [[200, 16, 44], [184, 26, 86], [160, 36, 136], [124, 44, 186], [88, 56, 205], [56, 66, 196]];
  // Lyric pixel gradient for each moody theme (single-hue and multicoloured); the header theme button cycles them. Other themes use shades of their accent.
  const themeSweeps = {
    geist: [[91, 107, 255], [180, 92, 255], [232, 52, 150], [255, 42, 70], [125, 92, 255]],
    crimson: [[255, 46, 72], [196, 18, 48], [240, 70, 104], [168, 22, 58], [226, 34, 60]],
    wine: [[226, 74, 132], [164, 28, 88], [240, 96, 150], [140, 34, 104], [204, 52, 116]],
    plum: [[196, 104, 236], [146, 48, 188], [222, 86, 196], [118, 58, 214], [172, 72, 220]],
    indigo: [[104, 112, 255], [70, 66, 222], [134, 92, 255], [58, 88, 232], [92, 98, 246]],
    steel: [[136, 170, 222], [82, 118, 190], [156, 184, 230], [96, 108, 204], [116, 146, 212]],
    // Multicoloured: several moody hues across each line.
    dusk: [[255, 44, 72], [196, 60, 200], [96, 96, 255], [150, 40, 190], [230, 40, 110]],
    velvet: [[240, 36, 64], [222, 56, 160], [150, 76, 255], [196, 30, 118], [255, 58, 92]],
    bruise: [[214, 52, 124], [140, 72, 246], [110, 152, 226], [176, 64, 210], [90, 90, 236]],
    ultraviolet: [[160, 84, 255], [226, 48, 170], [84, 84, 255], [196, 88, 240], [250, 50, 118]],
    nightshade: [[80, 90, 250], [230, 40, 64], [120, 156, 222], [190, 40, 130], [140, 70, 240]],
  };
  let sweepStops = themeSweeps.geist, themeKey = '';
  const BASE = [15, 14, 20]; // unlit pixel colour on the pixel wall: near black with a cool tint
  const SPARK = [120, 110, 170]; // dim lavender twinkles instead of white glitter

  let size = 9, colorMode = 'sweep', pixelOn = false;
  let dpr = 1, W = 0, H = 0, cols = 0, rows = 0, tcols = 0, trows = 0, image, noise, gapPattern;
  let mainMask, nextMask, halo, textKey = '', tileLevel, tileColor;
  let radius = new Float32Array(0), angle = new Float32Array(0);
  let embers = new Float32Array(0), particles = [], emberUntil = 0, ccols = 0, crows = 0;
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
    textKey = ''; tiles.clear(); sparks = []; ccols = Math.ceil(cols / BLOCK); crows = Math.ceil(rows / BLOCK); embers = new Float32Array(ccols * crows * 3); particles = []; waves = [];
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
  // Follow the theme: pick its gradient (or shades of its accent) and show it on the header button's swatch.
  const themeButton = document.querySelector('#theme-cycle'), themeDot = themeButton.querySelector('.theme-dot');
  function followTheme(now) {
    const key = `${body.dataset.theme}|${colorMode}|${pixelOn}`;
    if (key === themeKey) return; themeKey = key;
    accentAt = 0; readAccent(now);
    const shade = k => accent.map(c => Math.round(k > 1 ? c + (255 - c) * (k - 1) : c * k));
    sweepStops = themeSweeps[body.dataset.theme] || [shade(1), shade(.62), shade(1.22), shade(.78), shade(.9)];
    const css = c => `rgb(${c.join(',')})`, solid = colorMode === 'white' ? '#fff' : css(accent);
    themeDot.style.background = !pixelOn ? '' : colorMode === 'sweep' ? `linear-gradient(135deg,${sweepStops.slice(0, 4).map(css).join(',')})` : solid;
    themeButton.title = pixelOn ? 'Next lyric pixel color' : 'Next color theme';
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
  // ---- Regular drop pulses ----
  // Filled, organic color blobs on the chunky LED grid. Each audible beat gets a burst,
  // with its size and brightness shaped by the analysed waveform when available.
  const CHUNK = 5, BLOCK = CHUNK + 1;
  const ORIGIN = .6;
  const burstColors = [
    [0, 230, 255], [255, 190, 60], [110, 255, 150], [255, 42, 70],
    [180, 92, 255], [255, 30, 160], [72, 115, 255], [255, 104, 24],
  ];
  const TAU = Math.PI * 2;
  const between = (a, b) => a + Math.random() * (b - a);
  const reach = () => Math.hypot(ccols, crows) / 2; // centre to corner, in chunks
  // Explosive growth: very fast at first, then slowing sharply as it gets bigger (about 40% of the size in the first 10% of the time).
  const blast = p => (1 - Math.exp(-5 * p)) / (1 - Math.exp(-5));
  const hash = (x, y, seed) => { const n = Math.sin(x * 127.1 + y * 311.7 + seed) * 43758.5453; return n - Math.floor(n); }; // stable 0..1 per chunk
  let waves = [];
  const pulseRGB = [0, 0, 0];
  function middle(spread) { return [ccols * (.5 + (Math.random() - .5) * spread), crows * (.5 + (Math.random() - .5) * spread)]; }
  function deposit(x, y, c, v) {
    const xi = x | 0, yi = y | 0;
    if (!(v > 0) || xi < 0 || yi < 0 || xi >= ccols || yi >= crows) return;
    const o = (yi * ccols + xi) * 3;
    embers[o] = Math.min(420, embers[o] + c[0] * v); embers[o + 1] = Math.min(420, embers[o + 1] + c[1] * v); embers[o + 2] = Math.min(420, embers[o + 2] + c[2] * v);
    emberUntil = lastNow + 2000;
  }
  // Like deposit, but raises a block to a level instead of adding, so sweeping fronts can't saturate the screen.
  // Both skip a NaN level, which would otherwise stick in the buffer as a black block.
  function glow(x, y, c, v) {
    const xi = x | 0, yi = y | 0;
    if (!(v > 0) || xi < 0 || yi < 0 || xi >= ccols || yi >= crows) return;
    const o = (yi * ccols + xi) * 3;
    embers[o] = Math.max(embers[o], c[0] * v); embers[o + 1] = Math.max(embers[o + 1], c[1] * v); embers[o + 2] = Math.max(embers[o + 2], c[2] * v);
    emberUntil = lastNow + 2000;
  }
  // Keep the strongest blob's complete colour when bursts overlap, so bright
  // complementary colours stay saturated instead of mixing into white.
  function paintBlob(x, y, c, v) {
    const o = (y * ccols + x) * 3;
    if (Math.max(c[0], c[1], c[2]) * v <= Math.max(embers[o], embers[o + 1], embers[o + 2])) return;
    embers[o] = c[0] * v; embers[o + 1] = c[1] * v; embers[o + 2] = c[2] * v;
    emberUntil = lastNow + 2000;
  }
  // A random outline for one burst: lumpy (a few random harmonics that drift as it grows), stretched, tilted,
  // round, square or diamond, with ragged chunk edges that stay fixed for the burst so they don't flicker.
  function outline(lumpy, ragged, kinds = ['round']) {
    const tilt = Math.random() * Math.PI;
    return {
      kind: kinds[rand(kinds.length)], stretch: between(.7, 1.45), seed: Math.random() * 1000, ragged: between(.4, 1) * ragged,
      cos: Math.cos(tilt), sin: Math.sin(tilt),
      lumps: Array.from({ length: 3 }, () => ({ k: 2 + rand(5), amp: between(.3, 1) * lumpy, phase: Math.random() * TAU, drift: between(-3, 3) })),
    };
  }
  // Distance in chunks from a burst's origin to chunk (x, y), measured through its outline: inside when below the radius.
  function shapeDist(s, x, y, ox, oy, p) {
    const dx = x + .5 - ox, dy = y + .5 - oy;
    const u = (dx * s.cos + dy * s.sin) / s.stretch, v = (dy * s.cos - dx * s.sin) * s.stretch, a = Math.atan2(v, u);
    const d = s.kind === 'square' ? Math.max(Math.abs(u), Math.abs(v)) : s.kind === 'diamond' ? (Math.abs(u) + Math.abs(v)) * .75 : Math.hypot(u, v);
    let r = 1; for (const l of s.lumps) r += l.amp * Math.sin(l.k * a + l.phase + l.drift * p);
    return d / Math.max(.3, r) + (hash(x, y, s.seed) - .5) * s.ragged;
  }
  // A run of 3 palette colours, neighbours or every other one, going either way.
  function paletteRun() {
    const n = palette.length, step = 1 + rand(2), span = 2 * step, up = Math.random() < .5;
    const start = up ? rand(n - span) : span + rand(n - span);
    return [0, 1, 2].map(i => palette[start + (up ? i : -i) * step]);
  }
  function gradientAt(stops, t, out) {
    const f = Math.min(.999, Math.max(0, t)) * (stops.length - 1), i = f | 0, k = f - i, a = stops[i], b = stops[i + 1];
    for (let c = 0; c < 3; c++) out[c] = a[c] + (b[c] - a[c]) * k;
  }
  function breakBeat(beat, bpm, energy, index) {
    const known = Number.isFinite(energy?.kick?.[index]) && Number.isFinite(energy?.low?.[index])
      && Number.isFinite(energy?.mid?.[index]) && Number.isFinite(energy?.high?.[index]);
    const loud = known ? (energy.low[index] + energy.mid[index] + energy.high[index]) / 3 : .7;
    const kick = known ? energy.kick[index] : .7;
    if (loud < .12) return;
    const power = Math.min(1, .25 + .45 * loud + .35 * kick + (beat === 1 ? .12 : 0));
    const [x, y] = middle(ORIGIN);
    const period = 60000 / bpm;
    const accent = burstColors[rand(burstColors.length)];
    const remaining = burstColors.filter(color => color !== accent);
    const midColor = remaining.splice(rand(remaining.length), 1)[0];
    const outer = remaining[rand(remaining.length)];
    const colors = [tint(accent, .1), midColor, outer];
    const bare = body.dataset.break === 'on';
    const shape = outline(between(.12, .3), between(.5, 1.5));
    shape.stretch = between(.55, 1.75);
    waves.push({
      x, y, stops: colors, start: lastNow,
      dur: period * (bare ? between(1.4, 1.9) : between(1, 1.3)),
      R: reach() * between(.5, 1.075) * (.65 + .35 * power),
      power, shape, gradient: between(.8, 1.3),
      angle: Math.random() * TAU, drift: between(-1.6, 1.6),
    });
  }
  // ---- The drop itself ----
  // Full-strength impact on the first beat. Hypno (vortex) is the main animation,
  // alternating with Tunnel and Shatter; the two secondary impacts take turns.
  const IMPACT_BEATS = 3, IMPACT_FADE = 1, ARMS = 3;
  const PEAK = 1.5; // the opening flood; higher would bleach the colours towards white on the pixel wall
  const IMPACTS = ['tunnel', 'shatter'];
  const tint = (c, k) => c.map(v => v + (255 - v) * k); // pale tint of a colour, for the eye, cracks and shockwave
  const easeOut = p => 1 - (1 - p) ** 3;
  let impact = null, lastImpact = '', lastSecondary = '';
  function nextImpact() {
    if (lastImpact !== 'vortex') {
      lastImpact = 'vortex';
    } else {
      const choices = IMPACTS.filter(kind => kind !== lastSecondary);
      lastImpact = lastSecondary = choices[rand(choices.length)];
    }
    return lastImpact;
  }
  function dropImpact(bpm) {
    waves = [];
    embers.fill(0);
    const [x, y] = middle(.4), colors = paletteRun(), kind = nextImpact(); // never the exact centre, but near enough to fill the screen
    impact = { kind, x, y, colors, hot: colors.map(c => tint(c, .35)), start: lastNow, surge: lastNow, period: 60000 / bpm, big: true, beats: 0, seed: Math.random() * 1000 };
    if (kind === 'vortex') Object.assign(impact, { arms: Math.random() < .5 ? ARMS : -ARMS, K: between(1.8, 2.6), fill: between(.5, .62), drift: between(.18, .3), shape: outline(.08, .7) });
    else if (kind === 'tunnel') {
      const sides = [3, 4, 4, 6][rand(4)], dir = Math.random() < .5 ? 1 : -1;
      Object.assign(impact, { sides, seg: TAU / sides, apothem: Math.cos(Math.PI / sides), tilt: Math.random() * TAU, twist: dir * between(.35, .7), spin: -dir * between(.08, .16),
        stretch: between(.8, 1.25), K: between(2.2, 3), fill: between(.48, .6), drift: between(.22, .34) });
    } else if (kind === 'shatter') {
      // Glass shards: a Voronoi tiling of a few big shards around seeds that crowd a little towards the origin, so the
      // shards near the hit are smaller. No seed at the origin itself, so a hole opens there first and light pours out.
      // Each shard has its own brightness, like a facet of glass catching the light.
      const R = reach() * 1.35, seeds = [];
      for (let i = 9 + rand(3); i > 0; i--) { const r = R * Math.random() ** 1.15 + 1.5, a = Math.random() * TAU; seeds.push({ x: x + Math.cos(a) * r, y: y + Math.sin(a) * r }); }
      impact.shards = seeds.map((p, i) => ({ ...p, c: colors[i % 3], rim: tint(colors[i % 3], .35), v: between(.6, 1), spin: between(-.22, .22), flash: 0 }));
      impact.push = between(.035, .05);
    }
    body.dataset.impact = kind; // shows the canvas from this frame on, whatever data-drop says yet, and names the animation
  }
  // Called on each later beat. True while the impact still has the floor to itself.
  function impactBeat(beat) {
    impact.beats++; impact.surge = lastNow; impact.big = beat === 1;
    if (impact.shards) for (const s of impact.shards) s.flash = Math.random() < (impact.big ? .5 : .3) ? 1 : 0; // a random handful of shards flare on each beat
    if (impact.beats < IMPACT_BEATS + IMPACT_FADE) return true;
    endImpact();
    return false;
  }
  function endImpact() {
    if (!impact) return;
    impact = null;
    delete body.dataset.impact;
    embers.fill(0);
  }
  function stepImpact(now) {
    const w = impact, since = now - w.surge, b = w.beats + Math.min(1, since / w.period); // beats since the drop, smooth between beats
    if (b >= IMPACT_BEATS + IMPACT_FADE) { endImpact(); return; }
    const age = now - w.start, gone = Math.max(0, (b - IMPACT_BEATS) / IMPACT_FADE), R = reach();
    const hit = Math.exp(-since / (w.period * .35)); // 1 on each beat, decaying through it
    const level = Math.min(PEAK, (1 + (PEAK - 1) * Math.exp(-age / 900)) * (1 + (w.big ? .45 : .25) * hit)) * (1 - .4 * gone);
    const flood = age < 110 ? 1 : Math.exp(-(age - 110) / 260); // 1 while the screen is one solid flood, falling as it opens
    const lurch = w.beats + easeOut(Math.min(1, since / 170)); // jumps by one on every beat, quickly but not in one frame
    const front = age < 520 ? R * 1.3 * blast(age / 520) : -9; // the pale shockwave
    const args = [w, b, gone, R, hit, level, flood, lurch, front, age, since];
    (steppers[w.kind] || stepVortex)(...args);
  }
  function stepVortex(w, b, gone, R, hit, level, flood, lurch, front, age) {
    const fill = w.fill + (1 - w.fill) * flood; // a solid flood that opens into arms
    const phase = w.drift * b + .3 * lurch; // steady pour plus a lurch on every beat
    const eye = 1.2 + 1.4 * hit * (w.big ? 1 : .6) + 1.2 * Math.exp(-age / 250);
    const hot = w.hot[w.beats % 3], s = w.shape;
    for (let y = 0; y < crows; y++) for (let x = 0; x < ccols; x++) {
      if (gone && hash(x, y, w.seed + 5) < gone) continue; // dissolving: chunks drop out in random order
      const d = Math.max(0, shapeDist(s, x, y, w.x, w.y, b * .1)), dx = x + .5 - w.x, dy = y + .5 - w.y;
      const a = Math.atan2((dy * s.cos - dx * s.sin) * s.stretch, (dx * s.cos + dy * s.sin) / s.stretch);
      const ph = w.K * Math.log(1 + d) + w.arms * a / TAU - phase, band = Math.floor(ph), f = ph - band, c = w.colors[((band % 3) + 3) % 3];
      if (Math.abs(d - front) < 1.1) glow(x, y, hot, 1);
      else if (d < eye) glow(x, y, hot, Math.min(1, level));
      else if (f < fill) glow(x, y, c, level * (.6 + .4 * Math.min(1, d / (R * .5))) * (.85 + .15 * (1 - f / fill))); // deeper is dimmer
      else glow(x, y, c, .1 * level); // the gaps between arms stay faintly lit
    }
  }
  // Tunnel: polygon "radius" of each chunk in a frame that twists with distance, mapped through a log so rings
  // near the eye are packed tight and widen as they rush outward, like perspective.
  function stepTunnel(w, b, gone, R, hit, level, flood, lurch, front, age) {
    const fill = w.fill + (1 - w.fill) * flood;
    const phase = w.drift * b + .45 * lurch, spin = w.tilt + w.spin * (b + 2 * lurch); // pour and lurch outward, spin a notch on every beat
    const eye = 1 + 1.2 * hit * (w.big ? 1 : .6) + 1.4 * Math.exp(-age / 250), newest = w.hot[w.beats % 3];
    const born = hit > .15 ? Math.floor(w.K * Math.log(1 + eye) - phase) + 1 : -Infinity; // the rings emerging from the eye on this beat
    for (let y = 0; y < crows; y++) for (let x = 0; x < ccols; x++) {
      if (gone && hash(x, y, w.seed + 5) < gone) continue;
      const dx = (x + .5 - w.x) / w.stretch, dy = (y + .5 - w.y) * w.stretch, r = Math.hypot(dx, dy);
      const a = Math.atan2(dy, dx) - spin - w.twist * Math.log(1 + r), m = ((a % w.seg) + w.seg) % w.seg - w.seg / 2;
      const d = r * Math.cos(m) / w.apothem, ph = w.K * Math.log(1 + d) - phase, band = Math.floor(ph), f = ph - band;
      const c = w.colors[((band % 3) + 3) % 3];
      if (Math.abs(Math.hypot(x + .5 - w.x, y + .5 - w.y) - front) < 1.1) glow(x, y, newest, 1);
      else if (d < eye) glow(x, y, newest, Math.min(1, level));
      // The rings emerging on this beat flare pale, then cool to their colour as they move out.
      else if (f < fill) glow(x, y, band <= born ? newest : c, level * (.62 + .38 * Math.min(1, d / (R * .5))));
      else glow(x, y, c, .08 * level);
    }
  }
  // Shatter: each shard is its Voronoi cell pushed outward from the origin (scaled about it, so shards never overlap)
  // and turned a little about its own seed. A chunk belongs to shard i when, moved back by that shard's motion, it
  // lies in cell i. Cracks are the chunks next to a cell edge.
  function stepShatter(w, b, gone, R, hit, level, flood, lurch, front, age) {
    // A solid flood, then cracks, a first jolt apart within 300 ms, and a lurch outward on every beat.
    const k = age < 110 ? 0 : w.push * (.5 * easeOut(Math.min(1, (age - 110) / 300)) + .35 * b + lurch), crack = age < 110 ? -1 : .5 + .3 * flood, list = w.shards;
    const turn = list.map(s => { const t = s.spin * k * 2.2; return [Math.cos(t), Math.sin(t)]; });
    for (let y = 0; y < crows; y++) for (let x = 0; x < ccols; x++) {
      if (gone && hash(x, y, w.seed + 5) < gone) continue;
      const px = x + .5, py = y + .5;
      let hitShard = -1, edge = 0;
      for (let i = 0; i < list.length && hitShard < 0; i++) {
        const s = list[i], [cs, sn] = turn[i];
        const ox = px - (s.x - w.x) * k - s.x, oy = py - (s.y - w.y) * k - s.y; // undo the push...
        const qx = s.x + ox * cs + oy * sn, qy = s.y - ox * sn + oy * cs; // ...and the turn
        const di = (qx - s.x) ** 2 + (qy - s.y) ** 2;
        let near = Infinity, inside = true;
        for (let j = 0; j < list.length; j++) {
          if (j === i) continue;
          const t = list[j], dj = (qx - t.x) ** 2 + (qy - t.y) ** 2;
          if (dj < di) { inside = false; break; }
          near = Math.min(near, (dj - di) / (2 * Math.hypot(t.x - s.x, t.y - s.y))); // distance to the edge shared with t
        }
        if (inside) { hitShard = i; edge = near; }
      }
      const dist = Math.hypot(px - w.x, py - w.y);
      if (Math.abs(dist - front) < 1.1) { glow(x, y, w.hot[0], 1); continue; }
      if (hitShard < 0) { glow(x, y, w.hot[1], level * (.05 + .7 * Math.exp(-dist / (R * .35)) * (.6 + .4 * hit))); continue; } // light through the gaps
      const s = list[hitShard], flare = s.flash * hit;
      if (edge < crack) glow(x, y, s.rim, Math.min(1, level) * (.8 + .2 * flood)); // pale crack along the shard's rim
      else glow(x, y, s.c, level * s.v * (.7 + .3 * flood + .35 * flare) * (.82 + .18 * Math.min(1, edge / 4))); // a touch darker towards the rim
    }
  }
  const steppers = { vortex: stepVortex, tunnel: stepTunnel, shatter: stepShatter };
  function stepBreak(dt, now) {
    // Short trails; lingering is explicit per burst.
    if (now < emberUntil) { const fade = Math.exp(-dt / 75); for (let i = 0; i < embers.length; i++) embers[i] *= fade; }
    if (impact) stepImpact(now); // underneath: bursts drawn after it sit on top
    particles = particles.filter(p => {
      p.age += dt;
      const x0 = p.x, y0 = p.y, keep = Math.exp(-dt / p.drag);
      p.x += p.vx * dt; p.y += p.vy * dt; p.vx *= keep; p.vy *= keep;
      const k = p.age / p.life, v = .9 * Math.max(0, 1 - k) ** 1.3, steps = Math.max(1, Math.ceil(Math.hypot(p.x - x0, p.y - y0)));
      for (let s = 1; s <= steps; s++) deposit(x0 + (p.x - x0) * s / steps, y0 + (p.y - y0) * s / steps, p.c, v);
      return k < 1 && p.x > -5 && p.y > -5 && p.x < ccols + 5 && p.y < crows + 5;
    });
    waves = waves.filter(w => {
      const p = Math.max(0, (now - w.start) / w.dur);
      if (p >= 1) return false;
      const fade = Math.min(1, p * 17) * (1 - Math.max(0, (p - .1) / .9)) ** 1.05;
      const radius = w.R * (.08 + .92 * blast(Math.min(1, p / .825)));
      const angle = w.angle + w.drift * p;
      const cos = Math.cos(angle), sin = Math.sin(angle);
      for (let y = 0; y < crows; y++) for (let x = 0; x < ccols; x++) {
        const d = Math.max(0, shapeDist(w.shape, x, y, w.x, w.y, p));
        if (d >= radius) continue;
        const edge = Math.min(1, (radius - d) / 1.5);
        // A broad, curved wash shifts across the surface as the filled blob expands.
        const along = ((x + .5 - w.x) * cos + (y + .5 - w.y) * sin) / radius;
        const t = Math.min(1, Math.max(0, .42 + .55 * along + .16 * (d / radius)));
        gradientAt(w.stops, t ** w.gradient, pulseRGB);
        paintBlob(x, y, pulseRGB, 1.5 * w.power * fade * edge);
      }
      return true;
    });
  }
  // The beat clock runs for the Mosaic lightning party effect and whenever drop animations are allowed, not just during
  // drops (instrumental.js sets data-drop), so it is already counting when a drop's first beat arrives and the impact
  // lands on that beat's frame.
  const dropOn = () => body.dataset.drop === 'on';
  const mosaicOn = () => body.dataset.effects === 'mosaic' || dropOn();
  const dropChoice = document.querySelector('#break-choice');
  const dropsAllowed = () => dropChoice.value === 'animate' && !reduced.matches;
  const BEHIND_LYRICS = .4, FULL = 1.5; // drop animation brightness while lyrics are on screen, and with none (data-break)
  function status(textValue) { if (textValue !== message) { message = textValue; note.textContent = textValue; } }
  // True when the beat clock has just stepped onto the first beat of a drop phrase (not jumped into one).
  function dropStarts(grid, key, previous) {
    if (typeof key !== 'number' || typeof previous !== 'number' || key <= previous || key - previous > 2) return false;
    return !!availablePhraseSections(grid)?.some(section => section.role === 'drop' && section.start > previous && section.start <= key);
  }
  function beatClock(now, dt) {
    const mosaic = mosaicOn(), allowed = dropsAllowed(), say = textValue => { if (mosaic) status(textValue); };
    if (!allowed) endImpact();
    if (!mosaic && !allowed) { lastKey = null; return; }
    if (reduced.matches) { say('Off: reduced motion is enabled on this device.'); lastKey = null; return; }
    const name = state?.activeDeck, track = state?.decks?.[name];
    if (!(state && Date.now() - state.updatedAt <= 3000 && track?.playing && track.bpm > 0)) { say('Waiting for a playing deck.'); lastKey = null; endImpact(); return; }
    const beats = gridFor(track), bpm = baseBpm(track);
    const t = beatTime(name, track); // heard beat at the moment this frame is seen
    let key, beat;
    if (beats.beats?.length && t >= beats.beats[0].at) { key = lastBeat(beats.beats, t); beat = beats.beats[key].beat; say('Pulses on the Rekordbox beat grid.'); }
    else { const i = Math.floor(t / (60000 / bpm)); key = `bpm${i}`; beat = ((i % 4) + 4) % 4 + 1; say(beats.beats === null ? 'Finding beat grid… timing estimated from BPM.' : 'No analysed beat grid found; timing estimated from BPM.'); }
    if (key !== lastKey) {
      if (impact && !(typeof key === 'number' && typeof lastKey === 'number' && key > lastKey && key - lastKey <= 2)) endImpact(); // a cue or jump
      if (lastKey !== null) {
        if (allowed && dropStarts(beats, key, lastKey)) dropImpact(track.bpm);
        else if (impact && impactBeat(beat)) { /* the impact has the first bar to itself */ }
        else if (dropOn()) breakBeat(beat, track.bpm, beats.energy, key);
        else if (body.dataset.effects === 'mosaic') onBeat(beat, now);
      }
      lastKey = key;
    }
    if (mosaic && Math.random() < dt / 1000 * 14) sparks.push({ i: rand(cols * rows), born: now });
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
    pixelOn = body.dataset.pixel === 'on'; followTheme(now);
    beatClock(now, dt);
    if (!mosaicOn()) { tiles.clear(); sparks = []; }
    if (particles.length || waves.length || impact || lastNow < emberUntil) stepBreak(dt, now);
    // The drop impact hits at full strength, then settles quickly to the behind-lyrics level.
    const glowing = lastNow < emberUntil, gain = body.dataset.break === 'on' ? FULL : BEHIND_LYRICS;
    const glowGain = impact ? gain + (FULL - gain) * Math.exp(-(now - impact.start) / 350) : gain;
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
        if (pixelOn) { r = BASE[0] * n; g = BASE[1] * n; b = BASE[2] * n; }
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
        if (glowing && x % BLOCK !== CHUNK && y % BLOCK !== CHUNK) {
          const e = (((y / BLOCK) | 0) * ccols + ((x / BLOCK) | 0)) * 3;
          const gain = pixelOn && body.dataset.break !== 'on' && !impact
            ? glowGain * (mainMask[i] ? .15 : nextMask[i] || halo[i] ? .4 : 1)
            : glowGain;
          r += embers[e] * gain; g += embers[e + 1] * gain; b += embers[e + 2] * gain;
        }
        const spark = lit.get(i);
        if (spark) { r += SPARK[0] * spark; g += SPARK[1] * spark; b += SPARK[2] * spark; }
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
  // In pixel mode the header theme button changes the lyric pixels, so leave White for the theme gradient.
  themeButton.addEventListener('click', () => { if (body.dataset.pixel === 'on' && colorMode === 'white') setColor('sweep'); });
  addEventListener('resize', resize);
  setColor(load('geist-pixel-color', 'sweep')); setSize(load('geist-pixel-size', 9)); setPixel(load('geist-pixel', 'off'));
  requestAnimationFrame(frame);
})();
