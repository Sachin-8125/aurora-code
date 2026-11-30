import { build, context } from 'esbuild';

const watch = process.argv.includes('--watch');
const shared = { bundle: true, logLevel: 'info', sourcemap: watch, minify: !watch };

const configs = [
  { ...shared, entryPoints: ['src/extension.ts'], outfile: 'dist/extension.js',
    platform: 'node', format: 'cjs', target: 'node20', external: ['vscode'] },
  { ...shared, entryPoints: ['webview/main.ts'], outfile: 'dist/webview.js',
    platform: 'browser', format: 'iife', target: 'es2022' },
];

if (watch) {
  for (const c of configs) await (await context(c)).watch();
} else {
  for (const c of configs) await build(c);
}