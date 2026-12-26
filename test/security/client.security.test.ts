/*
 * SEC review - web client: static guards against XSS sinks, inline scripts (the CSP forbids them), token handling and
 * the service worker's notification target.
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const webSrc = join(root, 'src', 'web');

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      if (name !== '__tests__' && name !== 'node_modules') walk(p, out);
    } else if (/\.(ts|tsx|html)$/.test(name) && !/\.(test|cases)\.tsx?$/.test(name)) out.push(p);
  }
  return out;
}

describe('SEC-CLIENT solid', () => {
  it('SOLID: no HTML-injection sinks anywhere in the shipped client code (React escapes everything it renders)', () => {
    const sinks = /dangerouslySetInnerHTML|\.(?:inner|outer)HTML\s*=|insertAdjacentHTML|document\.write|\beval\s*\(|new Function\s*\(|\bsrcdoc\b|javascript:|createContextualFragment/;
    const hits: string[] = [];
    for (const file of walk(webSrc)) {
      const text = readFileSync(file, 'utf8');
      text.split('\n').forEach((line, i) => {
        if (sinks.test(line) && !/^\s*(\/\/|\*|\/\*)/.test(line)) hits.push(`${relative(root, file)}:${i + 1}: ${line.trim().slice(0, 80)}`);
      });
    }
    expect(hits).toEqual([]);
  });

  it('SOLID: the HTML entry point has no inline script or event-handler attribute (so script-src \'self\' can stay strict)', () => {
    const pages = [join(webSrc, 'index.html'), join(root, 'dist', 'web', 'index.html')].filter((p) => existsSync(p));
    expect(pages.length).toBeGreaterThan(0);
    for (const page of pages) {
      const html = readFileSync(page, 'utf8');
      for (const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
        expect(m[1], `${relative(root, page)}: script without src`).toMatch(/\bsrc=/);
        expect(m[2]!.trim(), `${relative(root, page)}: inline script body`).toBe('');
      }
      expect(html, relative(root, page)).not.toMatch(/\son[a-z]+\s*=/i);
    }
  });

  it('SOLID: the service worker only opens same-origin paths from a push payload (no open redirect) and caches only an allow-list of public GETs', () => {
    const sw = readFileSync(join(webSrc, 'sw.ts'), 'utf8');
    expect(sw).toMatch(/u\.origin === self\.location\.origin/);
    expect(sw).toMatch(/toAppPath\(payload\.url\)/);
    expect(sw).toMatch(/toAppPath\(data\?\.url\)/);
    const routes = readFileSync(join(webSrc, 'pwa', 'swRoutes.ts'), 'utf8');
    expect(routes).toMatch(/method !== 'GET'\) return null/);
    expect(routes).not.toMatch(/\/api\/(?:auth|push|chat)/);
    expect(routes).toMatch(/!hasAuthorization/); // signed-in leaderboard reads (they carry `me`) are never cached
  });

  it('SOLID: the bearer token is never logged, never put in a cookie and only persisted in client/http.ts', () => {
    const offenders: string[] = [];
    const persisted: string[] = [];
    for (const file of walk(webSrc)) {
      const text = readFileSync(file, 'utf8');
      if (/document\.cookie|console\.[a-z]+\([^)]*\b(?:token|authorization)\b/i.test(text)) offenders.push(relative(root, file));
      if (/(?:local|session)Storage\.setItem\(\s*(?:TOKEN_KEY|['"]kb\.token)/.test(text)) persisted.push(relative(root, file));
    }
    expect(offenders).toEqual([]);
    expect(persisted).toEqual(['src/web/client/http.ts']);
  });
});
