import { build } from 'esbuild';

await build({
  entryPoints: ['src/launch.mjs'],
  outfile: 'dist/launch.js',
  bundle: true,
  format: 'iife',
  globalName: 'MigLaunch',
  platform: 'browser',
  target: 'es2020',
  minify: true,
  inject: ['src/shim.mjs'],
  alias: { util: './src/util-stub.mjs' },
  define: { global: 'globalThis', 'process.env.NODE_ENV': '"production"', 'process.env.ANCHOR_BROWSER': '"1"' },
  logLevel: 'info'
});
