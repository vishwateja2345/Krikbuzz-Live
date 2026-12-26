/** Surface the chart sits on (--surface in tokens.css), needed only to measure contrast. */
const SURFACE = [0x12, 0x1c, 0x21] as const;

function parseHex(hex: string): [number, number, number] | null {
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return null;
  const h = m[1]!.length === 3 ? [...m[1]!].map((c) => c + c).join('') : m[1]!;
  return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)) as [number, number, number];
}

function luminance([r, g, b]: readonly [number, number, number]): number {
  const f = (v: number) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}

export function contrastOnSurface(rgb: readonly [number, number, number]): number {
  const a = luminance(rgb);
  const b = luminance(SURFACE);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

/** Lightens a team colour towards white until a 3:1 line contrast holds; returns null when it is not a hex colour. */
export function lineColor(hex: string): string | null {
  const rgb = parseHex(hex);
  if (!rgb) return null;
  let mix = 0;
  let cur = rgb;
  while (contrastOnSurface(cur) < 3 && mix < 1) {
    mix += 0.1;
    cur = rgb.map((v) => Math.round(v + (255 - v) * mix)) as [number, number, number];
  }
  return `#${cur.map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}

/** Colours for the two lines; the dash style (not colour) is what always tells them apart. */
export function lineColors(a: string, b: string): [string, string] {
  return [lineColor(a) ?? 'var(--accent)', lineColor(b) ?? 'var(--info)'];
}
