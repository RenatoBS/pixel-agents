import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { HOOK_SCRIPTS_DIR } from '../../../constants.js';
import { CLAUDE_HOOK_SCRIPT_NAME } from '../claude/constants.js';
import { CODEX_HOOK_EVENTS, CODEX_HOOK_SCRIPT_NAME } from './constants.js';

/** Marker string used to identify Pixel Agents hook entries in Codex's hooks config. */
const HOOK_SCRIPT_MARKER = CODEX_HOOK_SCRIPT_NAME;

/** A single hook entry in Codex's ~/.codex/hooks.json config. Same shape as Claude's
 *  settings.json hooks entries (matcher + nested command hooks). */
interface CodexHookEntry {
  matcher: string;
  hooks: Array<{
    type: string;
    command: string;
    timeout?: number;
  }>;
}

/** Shape of ~/.codex/hooks.json. Unlike Claude (hooks live inside settings.json
 *  alongside permissions etc.), this file is dedicated to hooks -- but we still
 *  preserve unknown top-level keys defensively in case Codex adds more later. */
interface CodexHooksConfig {
  hooks?: Record<string, CodexHookEntry[]>;
  [key: string]: unknown;
}

function getCodexHooksPath(): string {
  return path.join(os.homedir(), '.codex', 'hooks.json');
}

function getHookScriptPath(): string {
  return path.join(os.homedir(), HOOK_SCRIPTS_DIR, CODEX_HOOK_SCRIPT_NAME);
}

function readCodexHooks(): CodexHooksConfig {
  const p = getCodexHooksPath();
  try {
    if (fs.existsSync(p)) {
      return JSON.parse(fs.readFileSync(p, 'utf-8')) as CodexHooksConfig;
    }
  } catch (e) {
    console.error(`[Pixel Agents] Failed to read Codex hooks: ${e}`);
  }
  return {};
}

function writeCodexHooks(cfg: CodexHooksConfig): void {
  const p = getCodexHooksPath();
  const dir = path.dirname(p);
  try {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const tmp = p + '.pixel-agents-tmp';
    fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), 'utf-8');
    fs.renameSync(tmp, p);
  } catch (e) {
    console.error(`[Pixel Agents] Failed to write Codex hooks: ${e}`);
  }
}

function isOurHookEntry(entry: CodexHookEntry): boolean {
  return entry.hooks?.some((h) => h.command.includes(HOOK_SCRIPT_MARKER)) ?? false;
}

/** Older multi-provider builds installed the Claude hook script into Codex's
 * dedicated hooks.json. That script posts to /api/hooks/claude, so leaving it
 * behind misclassifies every Codex session and can create a duplicate Agent
 * beside a pending Codex launch. Codex's config cannot contain genuine Claude
 * hooks, so these entries are safe to migrate/remove here. */
function isLegacyClaudeHookEntry(entry: CodexHookEntry): boolean {
  return entry.hooks?.some((h) => h.command.includes(CLAUDE_HOOK_SCRIPT_NAME)) ?? false;
}

function isPixelAgentsHookEntry(entry: CodexHookEntry): boolean {
  return isOurHookEntry(entry) || isLegacyClaudeHookEntry(entry);
}

function makeHookCommand(): string {
  return `node "${getHookScriptPath()}"`;
}

function makeHookEntry(): CodexHookEntry {
  return {
    matcher: '',
    hooks: [
      {
        type: 'command',
        command: makeHookCommand(),
        timeout: 5,
      },
    ],
  };
}

export function areHooksInstalled(): boolean {
  const cfg = readCodexHooks();
  if (!cfg.hooks) return false;
  return CODEX_HOOK_EVENTS.every((event) => {
    const entries = cfg.hooks?.[event];
    return Array.isArray(entries) && entries.some(isOurHookEntry);
  });
}

export function installHooks(): void {
  const cfg = readCodexHooks();
  if (!cfg.hooks) cfg.hooks = {};

  let changed = false;
  for (const event of CODEX_HOOK_EVENTS) {
    if (!Array.isArray(cfg.hooks[event])) cfg.hooks[event] = [];
    const entries = cfg.hooks[event];
    const filtered = entries.filter((e) => !isPixelAgentsHookEntry(e));
    filtered.push(makeHookEntry());
    if (JSON.stringify(filtered) !== JSON.stringify(entries)) {
      cfg.hooks[event] = filtered;
      changed = true;
    }
  }

  if (changed) {
    writeCodexHooks(cfg);
    console.log('[Pixel Agents] Hooks installed in ~/.codex/hooks.json');
  }
}

export function uninstallHooks(): void {
  const cfg = readCodexHooks();
  if (!cfg.hooks) return;

  let changed = false;
  for (const event of Object.keys(cfg.hooks)) {
    const entries = cfg.hooks[event];
    if (!Array.isArray(entries)) continue;
    const filtered = entries.filter((e) => !isPixelAgentsHookEntry(e));
    if (filtered.length !== entries.length) {
      cfg.hooks[event] = filtered;
      changed = true;
    }
    if (cfg.hooks[event].length === 0) delete cfg.hooks[event];
  }
  if (cfg.hooks && Object.keys(cfg.hooks).length === 0) delete cfg.hooks;

  if (changed) {
    writeCodexHooks(cfg);
    console.log('[Pixel Agents] Hooks removed from ~/.codex/hooks.json');
  }
}

/** Copy the shipped hook script from the extension to ~/.pixel-agents/hooks/.
 *  Returns true if the script was copied, false if the source was missing or the
 *  copy failed, so callers can report the failure instead of logging a false
 *  success (matches claudeHookInstaller's copyHookScript contract). */
export function copyHookScript(extensionPath: string): boolean {
  const src = path.join(extensionPath, 'dist', 'hooks', CODEX_HOOK_SCRIPT_NAME);
  const dst = getHookScriptPath();
  const dstDir = path.dirname(dst);

  try {
    if (!fs.existsSync(dstDir)) fs.mkdirSync(dstDir, { recursive: true, mode: 0o700 });
    if (!fs.existsSync(src)) {
      console.warn(`[Pixel Agents] Codex hook script not found at ${src}`);
      return false;
    }
    fs.copyFileSync(src, dst);
    fs.chmodSync(dst, 0o700);
    console.log(`[Pixel Agents] Codex hook script installed at ${dst}`);
    return true;
  } catch (e) {
    console.error(`[Pixel Agents] Failed to copy Codex hook script: ${e}`);
    return false;
  }
}
