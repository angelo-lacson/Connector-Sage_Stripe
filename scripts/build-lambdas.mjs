/**
 * Bundle each Lambda into dist/<app>/handler.mjs with esbuild.
 *
 * Bundling rather than shipping node_modules keeps the artefact to tens of
 * kilobytes and makes the workspace's `.js`-suffixed TypeScript imports resolve
 * without a separate tsc emit step. The AWS SDK v3 is present in the nodejs22.x
 * runtime, so it stays external — bundling it would add megabytes for nothing.
 *
 * `sam build` is not used to compile: it would need per-app package.json
 * dependency resolution across a workspace. This script runs first, and the SAM
 * template points CodeUri at its output.
 */

import { build } from 'esbuild';
import { execSync } from 'node:child_process';
import { cpSync, mkdirSync, rmSync } from 'node:fs';

const apps = [
  { name: 'ingress', entry: 'apps/ingress/src/handler.ts' },
  { name: 'worker', entry: 'apps/worker/src/handler.ts' },
  { name: 'admin', entry: 'apps/admin/src/handler.ts' },
];

rmSync('dist', { recursive: true, force: true });

console.log('building operator dashboard…');
execSync('npm run build -w @stripe-sage/web', { stdio: 'inherit' });

for (const app of apps) {
  mkdirSync(`dist/${app.name}`, { recursive: true });
  const result = await build({
    entryPoints: [app.entry],
    outfile: `dist/${app.name}/handler.mjs`,
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'esm',
    sourcemap: true,
    minify: false, // stack traces in CloudWatch are worth more than bytes here
    external: ['@aws-sdk/*'],
    banner: {
      // esbuild's ESM output can reference require() via shims; give it one.
      js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
    },
    metafile: true,
    logLevel: 'warning',
  });
  const bytes = Object.values(result.metafile.outputs).reduce((n, o) => n + o.bytes, 0);
  console.log(`${app.name.padEnd(8)} ${(bytes / 1024).toFixed(1).padStart(7)} KB  dist/${app.name}/handler.mjs`);
}

cpSync('apps/web/dist', 'dist/admin/public', { recursive: true });
console.log('admin UI  copied to dist/admin/public');
