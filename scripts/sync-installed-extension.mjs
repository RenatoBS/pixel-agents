#!/usr/bin/env node
/**
 * Copy this tree's dist/ into any installed pablodelucca.pixel-agents folder
 * (Cursor / VS Code). A symlink is not enough: the webview host refuses to
 * load assets that resolve outside the extension directory.
 *
 * No-ops when dist/ is missing or no matching install is found (CI, machines
 * that only use F5). Never fails the calling build.
 *
 * Usage: node scripts/sync-installed-extension.mjs
 */
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const srcDist = path.join(root, 'dist');
const PREFIX = 'pablodelucca.pixel-agents-';

function extensionHomes() {
  const home = os.homedir();
  return [
    path.join(home, '.cursor', 'extensions'),
    path.join(home, '.vscode', 'extensions'),
  ];
}

function installedExtensionDirs() {
  const dirs = [];
  for (const home of extensionHomes()) {
    if (!existsSync(home)) continue;
    for (const name of readdirSync(home)) {
      if (!name.startsWith(PREFIX)) continue;
      const dir = path.join(home, name);
      try {
        if (lstatSync(dir).isDirectory()) dirs.push(dir);
      } catch {
        // Ignore entries that vanish mid-scan.
      }
    }
  }
  return dirs;
}

function copyDist(destDist) {
  // A leftover symlink makes the webview host refuse assets. Replace it with
  // a real directory, then rsync incrementally so watch rebuilds stay cheap.
  if (existsSync(destDist) && lstatSync(destDist).isSymbolicLink()) {
    rmSync(destDist);
  }
  mkdirSync(destDist, { recursive: true });

  const rsync = spawnSync('rsync', ['-a', '--delete', `${srcDist}/`, `${destDist}/`], {
    encoding: 'utf8',
  });
  if (rsync.error || rsync.status !== 0) {
    rmSync(destDist, { recursive: true, force: true });
    cpSync(srcDist, destDist, { recursive: true, dereference: true, force: true });
  }
}

function sync() {
  if (!existsSync(srcDist)) {
    console.warn('[sync-installed] dist/ missing — skip');
    return;
  }

  const dests = installedExtensionDirs();
  if (dests.length === 0) return;

  for (const dest of dests) {
    const destDist = path.join(dest, 'dist');
    try {
      copyDist(destDist);
      console.log(`[sync-installed] ${destDist}`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.warn(`[sync-installed] Failed to copy into ${destDist}: ${message}`);
    }
  }
}

sync();
