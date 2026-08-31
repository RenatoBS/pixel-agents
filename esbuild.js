const esbuild = require('esbuild');
const fs = require('fs');
const path = require('path');

const production = process.argv.includes('--production');
const watch = process.argv.includes('--watch');

/** Extension version read from package.json at build time, inlined via esbuild `define`. */
const pkgVersion = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'package.json'), 'utf-8'),
).version;
const versionDefine = {
  'process.env.PIXEL_AGENTS_VERSION': JSON.stringify(pkgVersion),
};

/**
 * Copy assets folder to dist/assets
 */
function copyAssets() {
  const srcDir = path.join(__dirname, 'webview-ui', 'public', 'assets');
  const dstDir = path.join(__dirname, 'dist', 'assets');

  if (fs.existsSync(srcDir)) {
    // Remove existing dist/assets if present
    if (fs.existsSync(dstDir)) {
      fs.rmSync(dstDir, { recursive: true });
    }

    // Copy recursively
    fs.cpSync(srcDir, dstDir, { recursive: true });
    console.log('✓ Copied assets/ → dist/assets/');
  } else {
    console.log('ℹ️  assets/ folder not found (optional)');
  }
}

/**
 * Bundle hook scripts (TypeScript) to dist/hooks via esbuild.
 * Produces self-contained CJS files with shebang for each CLI to execute.
 * Discovers every server/src/providers/hook/<id>/hooks/<id>-hook.ts automatically
 * (one entry per provider), so adding a new provider doesn't require touching
 * this build script.
 */
function buildHooks() {
  const hooksRoot = path.join(__dirname, 'server', 'src', 'providers', 'hook');
  if (!fs.existsSync(hooksRoot)) return;
  const outDir = path.join(__dirname, 'dist', 'hooks');
  const esbuildLib = require('esbuild');
  let count = 0;
  for (const providerId of fs.readdirSync(hooksRoot)) {
    const entry = path.join(hooksRoot, providerId, 'hooks', `${providerId}-hook.ts`);
    if (!fs.existsSync(entry)) continue;
    esbuildLib.buildSync({
      entryPoints: [entry],
      bundle: true,
      platform: 'node',
      target: 'node18',
      format: 'cjs',
      outdir: outDir,
      banner: { js: '#!/usr/bin/env node' },
    });
    count++;
  }
  console.log(`✓ Built ${count} hook script(s) → dist/hooks/`);
}

/**
 * @type {import('esbuild').Plugin}
 */
const esbuildProblemMatcherPlugin = {
  name: 'esbuild-problem-matcher',

  setup(build) {
    build.onStart(() => {
      console.log('[watch] build started');
    });
    build.onEnd((result) => {
      result.errors.forEach(({ text, location }) => {
        console.error(`✘ [ERROR] ${text}`);
        console.error(`    ${location.file}:${location.line}:${location.column}:`);
      });
      console.log('[watch] build finished');
      // Keep the Cursor/VS Code install in lockstep with dist/ so Reload Window
      // picks up host changes without a VSIX round-trip. Must run after the
      // "build finished" line so the watch problem matcher can complete.
      if (watch && result.errors.length === 0) {
        syncInstalledExtension();
      }
    });
  },
};

async function main() {
  const ctx = await esbuild.context({
    entryPoints: ['adapters/vscode/extension.ts'],
    bundle: true,
    format: 'cjs',
    minify: production,
    sourcemap: !production,
    sourcesContent: false,
    platform: 'node',
    outfile: 'dist/extension.js',
    external: ['vscode'],
    define: versionDefine,
    logLevel: 'silent',
    plugins: [
      /* add to the end of plugins array */
      esbuildProblemMatcherPlugin,
    ],
  });
  if (watch) {
    await ctx.watch();
  } else {
    await ctx.rebuild();
    await ctx.dispose();
    // Copy assets and hooks after build
    copyAssets();
    buildHooks();
    await buildCli();
    syncInstalledExtension();
  }
}

/** Bundle the standalone CLI entry point. */
async function buildCli() {
  await esbuild.build({
    entryPoints: ['server/src/cli.ts'],
    bundle: true,
    format: 'cjs',
    minify: production,
    sourcemap: !production,
    platform: 'node',
    outfile: 'dist/cli.js',
    external: ['fastify', '@fastify/websocket', '@fastify/static', '@fastify/cors'],
    define: versionDefine,
    logLevel: 'silent',
  });
  if (!production) {
    console.log('[build] CLI bundled: dist/cli.mjs');
  }
}

/** Copy dist/ into ~/.cursor (and ~/.vscode) installs. Never throws. */
function syncInstalledExtension() {
  try {
    require('child_process').execFileSync(
      process.execPath,
      [path.join(__dirname, 'scripts', 'sync-installed-extension.mjs')],
      { stdio: 'inherit' },
    );
  } catch (err) {
    console.warn(`[sync-installed] skipped: ${err.message}`);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
