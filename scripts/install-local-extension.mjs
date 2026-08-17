#!/usr/bin/env node
/**
 * Build this working tree's extension, package it as a .vsix, and install it
 * into whichever editor CLI(s) are on PATH (code, cursor) -- replacing the
 * Marketplace-published `pablodelucca.pixel-agents` build with this one.
 *
 * Run any time you want your local changes to be the extension you actually
 * use day-to-day, instead of only being visible via F5's Extension
 * Development Host.
 *
 * Usage: npm run install:local
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
const vsixName = `${pkg.name}-${pkg.version}.vsix`;
const vsixPath = path.join(root, vsixName);
const extensionId = `${pkg.publisher}.${pkg.name}`;

function run(cmd, args) {
  console.log(`\n$ ${cmd} ${args.join(' ')}`);
  execFileSync(cmd, args, { stdio: 'inherit', cwd: root });
}

console.log('[install-local] Building production bundle (compile, lint, typecheck, webview)...');
run('npm', ['run', 'package']);

console.log('[install-local] Packaging .vsix...');
run('npx', ['--yes', '@vscode/vsce', 'package', '--no-dependencies']);

// Try every editor CLI that might be on PATH; a machine can have both.
const editorClis = ['cursor', 'code'];
let installedInto = [];
for (const bin of editorClis) {
  try {
    run(bin, ['--install-extension', vsixPath, '--force']);
    installedInto.push(bin);
  } catch (err) {
    console.warn(`[install-local] Skipped "${bin}" (not on PATH or install failed): ${err.message}`);
  }
}

if (installedInto.length === 0) {
  console.error(
    `\n[install-local] Neither "cursor" nor "code" was found on PATH. Install manually:\n` +
      `  Extensions panel -> "..." menu -> Install from VSIX... -> ${vsixPath}`,
  );
  process.exit(1);
}

console.log(
  `\n[install-local] Installed ${vsixName} as ${extensionId} into: ${installedInto.join(', ')}.\n` +
    `Reload the window (Cmd+Shift+P -> "Developer: Reload Window") to switch to this build.\n` +
    `Note: if the Marketplace version auto-updates, it will silently overwrite this local ` +
    `install again -- disable auto-update for "${extensionId}" in the Extensions panel if you ` +
    `want this build to stick.`,
);
