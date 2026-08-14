import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { HOOK_SCRIPTS_DIR } from '../../../constants.js';
import { CURSOR_HOOK_EVENTS, CURSOR_HOOK_SCRIPT_NAME } from './constants.js';

/**
 * Cursor hooks config lives at ~/.cursor/hooks.json (user-level).
 * Schema (from https://cursor.com/docs/agent/hooks):
 *   {
 *     "version": 1,
 *     "hooks": {
 *       "stop": [{ "command": "node /path/to/hook.js" }],
 *       "preToolUse": [...],
 *       ...
 *     }
 *   }
 */

const HOOK_SCRIPT_MARKER = CURSOR_HOOK_SCRIPT_NAME;

interface CursorHookEntry {
  command: string;
  [key: string]: unknown;
}

interface CursorHooksConfig {
  version?: number;
  hooks?: Record<string, CursorHookEntry[]>;
  [key: string]: unknown;
}

function getCursorHooksPath(): string {
  return path.join(os.homedir(), '.cursor', 'hooks.json');
}

function getHookScriptPath(): string {
  return path.join(os.homedir(), HOOK_SCRIPTS_DIR, CURSOR_HOOK_SCRIPT_NAME);
}

function readCursorHooks(): CursorHooksConfig {
  const p = getCursorHooksPath();
  try {
    if (fs.existsSync(p)) {
      return JSON.parse(fs.readFileSync(p, 'utf-8')) as CursorHooksConfig;
    }
  } catch (e) {
    console.error(`[Pixel Agents] Failed to read Cursor hooks: ${e}`);
  }
  return {};
}

function writeCursorHooks(cfg: CursorHooksConfig): void {
  const p = getCursorHooksPath();
  const dir = path.dirname(p);
  try {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const tmp = p + '.pixel-agents-tmp';
    fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), 'utf-8');
    fs.renameSync(tmp, p);
  } catch (e) {
    console.error(`[Pixel Agents] Failed to write Cursor hooks: ${e}`);
  }
}

function isOurHookEntry(entry: CursorHookEntry): boolean {
  return typeof entry.command === 'string' && entry.command.includes(HOOK_SCRIPT_MARKER);
}

function makeHookEntry(): CursorHookEntry {
  return { command: `node "${getHookScriptPath()}"` };
}

export function areHooksInstalled(): boolean {
  const cfg = readCursorHooks();
  if (!cfg.hooks) return false;
  return CURSOR_HOOK_EVENTS.every((event) => {
    const entries = cfg.hooks?.[event];
    return Array.isArray(entries) && entries.some(isOurHookEntry);
  });
}

export function installHooks(): void {
  const cfg = readCursorHooks();
  if (!cfg.version) cfg.version = 1;
  if (!cfg.hooks) cfg.hooks = {};

  let changed = false;
  for (const event of CURSOR_HOOK_EVENTS) {
    if (!Array.isArray(cfg.hooks[event])) cfg.hooks[event] = [];
    const entries = cfg.hooks[event];
    const filtered = entries.filter((e) => !isOurHookEntry(e));
    filtered.push(makeHookEntry());
    if (JSON.stringify(filtered) !== JSON.stringify(entries)) {
      cfg.hooks[event] = filtered;
      changed = true;
    }
  }

  if (changed) {
    writeCursorHooks(cfg);
    console.log('[Pixel Agents] Hooks installed in ~/.cursor/hooks.json');
  }
}

export function uninstallHooks(): void {
  const cfg = readCursorHooks();
  if (!cfg.hooks) return;

  let changed = false;
  for (const event of Object.keys(cfg.hooks)) {
    const entries = cfg.hooks[event];
    if (!Array.isArray(entries)) continue;
    const filtered = entries.filter((e) => !isOurHookEntry(e));
    if (filtered.length !== entries.length) {
      cfg.hooks[event] = filtered;
      changed = true;
    }
    if (cfg.hooks[event].length === 0) delete cfg.hooks[event];
  }
  if (cfg.hooks && Object.keys(cfg.hooks).length === 0) delete cfg.hooks;

  if (changed) {
    writeCursorHooks(cfg);
    console.log('[Pixel Agents] Hooks removed from ~/.cursor/hooks.json');
  }
}

/** Copy the shipped hook script from the extension to ~/.pixel-agents/hooks/.
 *  Returns true if the script was copied, false if the source was missing or the
 *  copy failed, so callers can report the failure instead of logging a false
 *  success (matches claudeHookInstaller's copyHookScript contract). */
export function copyHookScript(extensionPath: string): boolean {
  const src = path.join(extensionPath, 'dist', 'hooks', CURSOR_HOOK_SCRIPT_NAME);
  const dst = getHookScriptPath();
  const dstDir = path.dirname(dst);

  try {
    if (!fs.existsSync(dstDir)) fs.mkdirSync(dstDir, { recursive: true, mode: 0o700 });
    if (!fs.existsSync(src)) {
      console.warn(`[Pixel Agents] Cursor hook script not found at ${src}`);
      return false;
    }
    fs.copyFileSync(src, dst);
    fs.chmodSync(dst, 0o700);
    console.log(`[Pixel Agents] Cursor hook script installed at ${dst}`);
    return true;
  } catch (e) {
    console.error(`[Pixel Agents] Failed to copy Cursor hook script: ${e}`);
    return false;
  }
}
