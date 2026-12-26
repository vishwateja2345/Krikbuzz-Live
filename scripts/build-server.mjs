import { build } from 'esbuild';
import { rm } from 'node:fs/promises';

await rm(new URL('../dist/server', import.meta.url), { recursive: true, force: true });

await build({
  entryPoints: ['src/server/index.ts'],
  outfile: 'dist/server/index.js',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  packages: 'external',
  sourcemap: true,
  logLevel: 'info',
});
