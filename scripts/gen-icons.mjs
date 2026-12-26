#!/usr/bin/env node
// Regenerates every icon in src/web/public from the artwork below: node scripts/gen-icons.mjs
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const PUBLIC = fileURLToPath(new URL('../src/web/public/', import.meta.url));
const NAVY = '#0b1220';
const GREEN = '#22c55e';

const num = (n) => Math.round(n * 100) / 100;
const place = (cx, cy, rot, x, y) => [cx + x * Math.cos(rot) - y * Math.sin(rot), cy + x * Math.sin(rot) + y * Math.cos(rot)];

/** The visible half of a tilted great circle: the seam polyline plus evenly spaced stitches across it. */
function seam(cx, cy, r, { tilt = -28, squash = 0.42, spacing = 0.19, tick = 0.2 } = {}) {
  const rot = (tilt * Math.PI) / 180;
  const a = r;
  const b = r * squash;
  const steps = 240;
  const pts = [];
  for (let i = 0; i <= steps; i += 1) {
    const t = (Math.PI * i) / steps;
    pts.push({ x: a * Math.cos(t), y: b * Math.sin(t), nx: b * Math.cos(t), ny: a * Math.sin(t) });
  }
  const along = [0];
  for (let i = 1; i <= steps; i += 1) along.push(along[i - 1] + Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y));
  const count = Math.round(along[steps] / (spacing * r));
  let ticks = '';
  for (let k = 1; k < count; k += 1) {
    const i = along.findIndex((d) => d >= (along[steps] * k) / count);
    const { x, y, nx, ny } = pts[i];
    const half = (tick * r) / 2 / Math.hypot(nx, ny);
    const [x1, y1] = place(cx, cy, rot, x - nx * half, y - ny * half);
    const [x2, y2] = place(cx, cy, rot, x + nx * half, y + ny * half);
    ticks += `M${num(x1)} ${num(y1)}L${num(x2)} ${num(y2)}`;
  }
  const line = pts
    .filter((_, i) => i % 3 === 0)
    .map((p, i) => {
      const [x, y] = place(cx, cy, rot, p.x, p.y);
      return `${i ? 'L' : 'M'}${num(x)} ${num(y)}`;
    })
    .join('');
  return { line, ticks };
}

const BALL_GRADIENT = `<radialGradient id="ball" cx="36%" cy="30%" r="80%"><stop offset="0" stop-color="#4ade80"/><stop offset=".55" stop-color="${GREEN}"/><stop offset="1" stop-color="#15803d"/></radialGradient>`;
const STUMP_GRADIENT = `<linearGradient id="stump" x1="0" x2="1"><stop offset="0" stop-color="#f8fafc"/><stop offset=".55" stop-color="#e2e8f0"/><stop offset="1" stop-color="#94a3b8"/></linearGradient>`;
const GLOW_GRADIENT = `<radialGradient id="glow"><stop offset="0" stop-color="${GREEN}" stop-opacity=".22"/><stop offset="1" stop-color="${GREEN}" stop-opacity="0"/></radialGradient>`;
const ART_GRADIENTS = BALL_GRADIENT + STUMP_GRADIENT + GLOW_GRADIENT;

/** Three stumps and two bails behind a ball, centred in a 512 box. */
function artwork({ scale = 1 } = {}) {
  const ball = { cx: 289, cy: 311, r: 112, ring: 12 };
  const visible = ball.r - ball.ring / 2;
  const s = seam(ball.cx, ball.cy, visible);
  const stumps = [111, 167, 223].map((x) => `<rect x="${x}" y="103" width="26" height="252" rx="13" fill="url(#stump)"/>`).join('');
  const bails = [[115, 59], [175, 59]].map(([x, w]) => `<rect x="${x}" y="89" width="${w}" height="14" rx="7" fill="#4ade80"/>`).join('');
  return `<g transform="translate(256 256) scale(${scale}) translate(-256 -256)">
  ${stumps}${bails}
  <circle cx="${ball.cx}" cy="${ball.cy}" r="${ball.r}" fill="${NAVY}"/>
  <clipPath id="ballClip"><circle cx="${ball.cx}" cy="${ball.cy}" r="${visible}"/></clipPath>
  <circle cx="${ball.cx}" cy="${ball.cy}" r="${visible}" fill="url(#ball)"/>
  <g clip-path="url(#ballClip)" fill="none" stroke="#fff" stroke-linecap="round">
    <path d="${s.line}" stroke-width="9"/>
    <path d="${s.ticks}" stroke-width="6" opacity=".92"/>
  </g>
</g>`;
}

const wrap = (size, body, gradients = ART_GRADIENTS) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 512 512"><defs>${gradients}</defs>${body}</svg>`;

const background = (rounded) =>
  `<rect width="512" height="512"${rounded ? ' rx="112"' : ''} fill="${NAVY}"/><circle cx="300" cy="330" r="230" fill="url(#glow)"/>`;

const tile = (size, { rounded = true, scale = 1.1 } = {}) => wrap(size, background(rounded) + artwork({ scale }));

/** Simplified mark for tiny sizes: one big ball with a bold seam. */
function faviconSvg(size = 512) {
  const r = 190;
  const s = seam(256, 256, r, { tilt: -32, squash: 0.45, spacing: 0.3, tick: 0.26 });
  const body = `<rect width="512" height="512" rx="112" fill="${NAVY}"/>
<clipPath id="ballClip"><circle cx="256" cy="256" r="${r}"/></clipPath>
<circle cx="256" cy="256" r="${r}" fill="url(#ball)"/>
<g clip-path="url(#ballClip)" fill="none" stroke="#fff" stroke-linecap="round"><path d="${s.line}" stroke-width="34"/><path d="${s.ticks}" stroke-width="22"/></g>`;
  return wrap(size, body, BALL_GRADIENT);
}

function ogImage() {
  const w = 1200;
  const h = 630;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">
<defs>
  <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${NAVY}"/><stop offset="1" stop-color="#14213d"/></linearGradient>
  ${ART_GRADIENTS}
</defs>
<rect width="${w}" height="${h}" fill="url(#bg)"/>
<circle cx="260" cy="330" r="420" fill="url(#glow)"/>
<g transform="translate(70 115) scale(0.78)"><rect width="512" height="512" rx="112" fill="${NAVY}"/>${artwork({ scale: 1.1 })}</g>
<g font-family="Helvetica Neue, Helvetica, Arial, sans-serif" fill="#fff">
  <rect x="520" y="170" width="128" height="46" rx="23" fill="${GREEN}"/>
  <circle cx="548" cy="193" r="8" fill="#fff"/>
  <text x="566" y="202" font-size="26" font-weight="700" fill="${NAVY}">LIVE</text>
  <text x="520" y="318" font-size="92" font-weight="800">Krikbuzz Live</text>
  <text x="520" y="384" font-size="36" fill="#cbd5e1">Ball-by-ball scores, AI commentary,</text>
  <text x="520" y="432" font-size="36" fill="#cbd5e1">predictions and fan chat.</text>
</g>
</svg>`;
}

const png = { compressionLevel: 9, adaptiveFiltering: true, effort: 10 };
const out = (file) => join(PUBLIC, file);

async function write(file, svg, { flatten = false } = {}) {
  await mkdir(dirname(out(file)), { recursive: true });
  let img = sharp(Buffer.from(svg));
  if (flatten) img = img.flatten({ background: NAVY });
  const info = await img.png(png).toFile(out(file));
  console.log(`${file.padEnd(28)} ${info.width}x${info.height}  ${(info.size / 1024).toFixed(1)} KB`);
}

/** Maskable icons are cropped to a circle (80% of the side): nothing may be drawn outside it. */
async function assertInsideSafeZone(scale) {
  const size = 512;
  const { data, info } = await sharp(Buffer.from(wrap(size, artwork({ scale }))))
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const limit = size * 0.4;
  let worst = 0;
  for (let y = 0; y < info.height; y += 1) {
    for (let x = 0; x < info.width; x += 1) {
      if (data[(y * info.width + x) * info.channels + 3] > 16) worst = Math.max(worst, Math.hypot(x + 0.5 - size / 2, y + 0.5 - size / 2));
    }
  }
  if (worst > limit) throw new Error(`maskable artwork reaches ${worst.toFixed(1)}px from centre; limit ${limit}px`);
  console.log(`maskable safe zone ok: artwork reaches ${worst.toFixed(1)}px of ${limit}px`);
}

const MASKABLE_SCALE = 0.92;

await assertInsideSafeZone(MASKABLE_SCALE);
await mkdir(PUBLIC, { recursive: true });
await writeFile(out('favicon.svg'), faviconSvg().replace(/ width="512" height="512"/, ''));
await write('favicon-32.png', faviconSvg(32));
await write('icons/icon-192.png', tile(192));
await write('icons/icon-512.png', tile(512));
await write('icons/maskable-512.png', tile(512, { rounded: false, scale: MASKABLE_SCALE }));
await write('icons/apple-touch-icon.png', tile(180, { rounded: false, scale: 1.05 }), { flatten: true });
await write('og-image.png', ogImage());
