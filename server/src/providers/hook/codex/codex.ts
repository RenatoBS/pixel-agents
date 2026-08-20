import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import type { AgentEvent, HookProvider } from '../../../../../core/src/provider.js';
import { BASH_COMMAND_DISPLAY_MAX_LENGTH } from '../../../constants.js';
import {
  areHooksInstalled as installerAreHooksInstalled,
  installHooks as installerInstallHooks,
  uninstallHooks as installerUninstallHooks,
} from './codexHookInstaller.js';
import { CODEX_TERMINAL_NAME_PREFIX } from './constants.js';

// ── formatToolStatus ──
//
// Tool names below are grounded in real ~/.codex/sessions/**/*.jsonl rollout files
// (exec_command, update_plan, write_stdin, apply_patch, exec) read directly off disk.
// The PascalCase aliases (Bash, Edit, Write) are defensive extras in case the hooks
// layer normalizes names differently than the transcript does -- cheap insurance
// against a naming mismatch we can't fully verify without a live Codex install.

const PATCH_FILE_RE = /\*\*\* (?:Update|Add|Delete) File: (.+)/;

/** Best-effort extraction of a shell command string from a tool call's input,
 *  regardless of whether the field is named `cmd` or `command`, or (rarely) an
 *  argv array instead of a joined string. */
function extractCommand(input: Record<string, unknown>): string {
  if (typeof input.cmd === 'string') return input.cmd;
  if (typeof input.command === 'string') return input.command;
  if (Array.isArray(input.cmd)) return input.cmd.filter((c) => typeof c === 'string').join(' ');
  if (Array.isArray(input.command))
    return input.command.filter((c) => typeof c === 'string').join(' ');
  return '';
}

/** Best-effort extraction of a file path touched by an apply_patch call. The custom-tool
 *  call carries the raw patch text (not a structured file field), e.g.
 *  "*** Begin Patch\n*** Update File: src/foo.ts\n...". Falls back to structured
 *  file_path/path fields in case the hooks layer normalizes this differently. */
function extractPatchFile(input: unknown): string {
  if (typeof input === 'string') {
    const m = PATCH_FILE_RE.exec(input);
    return m ? path.basename(m[1].trim()) : '';
  }
  if (input && typeof input === 'object') {
    const inp = input as Record<string, unknown>;
    if (typeof inp.file_path === 'string') return path.basename(inp.file_path);
    if (typeof inp.path === 'string') return path.basename(inp.path);
    for (const key of ['patch', 'command', 'input']) {
      const val = inp[key];
      if (typeof val === 'string') {
        const m = PATCH_FILE_RE.exec(val);
        if (m) return path.basename(m[1].trim());
      }
    }
  }
  return '';
}

export function formatToolStatus(toolName: string, input?: unknown): string {
  const inp = (input ?? {}) as Record<string, unknown>;
  switch (toolName) {
    case 'exec_command':
    case 'exec':
    case 'local_shell':
    case 'shell':
    case 'Bash': {
      const cmd = extractCommand(inp);
      return `Running: ${cmd.length > BASH_COMMAND_DISPLAY_MAX_LENGTH ? cmd.slice(0, BASH_COMMAND_DISPLAY_MAX_LENGTH) + '…' : cmd}`;
    }
    case 'write_stdin':
      return 'Sending input';
    case 'apply_patch':
    case 'Edit':
    case 'Write': {
      const file = extractPatchFile(input);
      return file ? `Editing ${file}` : 'Editing files';
    }
    case 'update_plan':
      return 'Updating plan';
    case 'web_search':
    case 'WebSearch':
      return 'Searching the web';
    case 'view_image':
      return 'Viewing image';
    default:
      return `Using ${toolName}`;
  }
}

// ── Session directories ──
//
// Codex partitions sessions by DATE, not by workspace: files live at
//   ~/.codex/sessions/YYYY/MM/DD/rollout-<timestamp>-<uuid>.jsonl
// with `cwd` recorded inside session_meta rather than encoded in the path, and the
// filename is not the bare session id. This is verified against real files on disk.
// getSessionDirs() therefore returns a date-based hint (today + yesterday, to cover
// sessions that started before local midnight) rather than a workspace-specific dir --
// the real per-session correlation happens via the SessionStart hook's session_id,
// matched by filename suffix (see the Codex external-session adoption wiring).

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function dateDir(root: string, d: Date): string {
  return path.join(root, String(d.getFullYear()), pad2(d.getMonth() + 1), pad2(d.getDate()));
}

function sessionsRoot(): string {
  return path.join(os.homedir(), '.codex', 'sessions');
}

function getSessionDirs(_workspacePath: string): string[] {
  const root = sessionsRoot();
  const now = new Date();
  const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  // Return expected paths even if they don't exist yet -- caller tolerates missing dirs.
  return [dateDir(root, now), dateDir(root, yesterday)];
}

/** Root that holds every Codex session across all workspaces (date-partitioned, not
 *  workspace-partitioned). Used by the global session scanner ("Watch All Sessions"). */
function getAllSessionRoots(): string[] {
  return [sessionsRoot()];
}

/** Codex Desktop bulk-imports past conversations from other machines/devices into
 *  freshly-dated rollout files under today's date directory, one file per imported
 *  conversation, tagged `originator: "Codex Desktop"` in session_meta and, on every
 *  turn, a `task_complete` event whose `turn_id` is `external-import-turn-<n>`
 *  instead of a real turn id (verified against real ~/.codex/sessions files: a
 *  single sync produced a dozen such files across unrelated project directories
 *  within the same second). These are historical snapshots with no live process
 *  behind them -- they pass the generic size/recency activity filter and would
 *  otherwise spawn agent characters for sessions nobody is running. Read only the
 *  tail of the file (the marker sits in the last few records) to keep the check
 *  cheap during the 3s global scan. */
const IMPORTED_SESSION_MARKER = '"turn_id":"external-import-turn-';
const IMPORTED_SESSION_TAIL_BYTES = 8192;

function isAdoptableGlobalSession(transcriptPath: string): boolean {
  try {
    const fd = fs.openSync(transcriptPath, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const length = Math.min(size, IMPORTED_SESSION_TAIL_BYTES);
      const buffer = Buffer.alloc(length);
      fs.readSync(fd, buffer, 0, length, size - length);
      return !buffer.toString('utf-8').includes(IMPORTED_SESSION_MARKER);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // Unreadable file -- let the normal adoption path handle/skip it.
    return true;
  }
}

function getGlobalSessions(): Array<{ transcriptPath: string; projectDir: string }> {
  const sessions: Array<{ transcriptPath: string; projectDir: string }> = [];
  // Active sessions must have been written today (or just before midnight), so
  // scanning these two date directories avoids walking the entire Codex history
  // every three seconds while Watch All Sessions is enabled.
  for (const projectDir of getSessionDirs('')) {
    try {
      for (const file of fs.readdirSync(projectDir)) {
        if (file.endsWith('.jsonl'))
          sessions.push({ transcriptPath: path.join(projectDir, file), projectDir });
      }
    } catch {
      // A date directory may not exist yet.
    }
  }
  return sessions;
}

/** Codex's SessionStart hook doesn't ship transcript_path -- resolve it by searching
 *  today's/yesterday's date directory (getSessionDirs) for a filename ending in
 *  `-<sessionId>.jsonl`, since Codex partitions sessions by date rather than by
 *  workspace and the filename isn't the bare session id. */
function resolveTranscriptPath(sessionId: string, cwd: string): string | undefined {
  const suffix = `-${sessionId}.jsonl`;
  for (const dir of getSessionDirs(cwd)) {
    try {
      const match = fs.readdirSync(dir).find((f) => f.endsWith(suffix));
      if (match) return path.join(dir, match);
    } catch {
      /* date dir may not exist (yet) */
    }
  }
  return undefined;
}

function buildLaunchCommand(
  _sessionId: string,
  cwd: string,
  opts?: { bypassPermissions?: boolean },
): { command: string; args: string[]; env?: Record<string, string> } {
  // Codex's CLI doesn't accept a caller-chosen session id -- it always generates
  // its own (see HookProvider.usesCallerAssignedSessionId = false on this provider).
  const args = opts?.bypassPermissions ? ['--dangerously-bypass-approvals-and-sandbox'] : [];
  return { command: 'codex', args, env: { PWD: cwd } };
}

/** Reopen an exact Codex conversation after VS Code restores the shell terminal. */
function buildResumeCommand(
  sessionId: string,
  cwd: string,
): { command: string; args: string[]; env?: Record<string, string> } {
  return { command: 'codex', args: ['resume', sessionId], env: { PWD: cwd } };
}

// ── normalizeHookEvent ──
//
// Codex hook payload schema (verified against a real ~/.codex/hooks.json install,
// whose entries are byte-for-byte identical in shape to Claude Code's settings.json
// hooks -- same PascalCase event names, same field names, JSON on stdin):
//   { hook_event_name, session_id, cwd, transcript_path, tool_name, tool_input,
//     tool_use_id, source, reason, ... }
// Notable differences from Claude: no `Notification` event, no team/subagent config
// events (TeammateIdle/TaskCreated/TaskCompleted).

function normalizeHookEvent(
  raw: Record<string, unknown>,
): { sessionId: string; event: AgentEvent } | null {
  const eventName = raw.hook_event_name;
  const sessionId = raw.session_id;
  if (typeof eventName !== 'string' || typeof sessionId !== 'string') return null;

  switch (eventName) {
    case 'PreToolUse': {
      const toolName = typeof raw.tool_name === 'string' ? raw.tool_name : '';
      const toolInput =
        typeof raw.tool_input === 'object' && raw.tool_input !== null
          ? (raw.tool_input as Record<string, unknown>)
          : {};
      return {
        sessionId,
        event: {
          kind: 'toolStart',
          toolId: `hook-${Date.now()}`,
          toolName,
          input: toolInput,
        },
      };
    }

    case 'PostToolUse':
      return { sessionId, event: { kind: 'toolEnd', toolId: 'current' } };

    case 'Stop':
      return { sessionId, event: { kind: 'turnEnd' } };

    case 'UserPromptSubmit':
      // No normalized kind for user prompts (matches Claude's provider); silently ignore.
      return null;

    case 'SubagentStart': {
      const agentType = typeof raw.agent_type === 'string' ? raw.agent_type : 'unknown';
      return {
        sessionId,
        event: {
          kind: 'subagentStart',
          parentToolId: 'current',
          toolId: `hook-sub-${agentType}-${Date.now()}`,
          toolName: agentType,
          input: raw,
        },
      };
    }

    case 'SubagentStop':
      return {
        sessionId,
        event: { kind: 'subagentEnd', parentToolId: 'current', toolId: 'current' },
      };

    case 'PermissionRequest':
      return { sessionId, event: { kind: 'permissionRequest' } };

    case 'SessionStart':
      return {
        sessionId,
        event: {
          kind: 'sessionStart',
          source: typeof raw.source === 'string' ? raw.source : undefined,
          transcriptPath:
            typeof raw.transcript_path === 'string' ? (raw.transcript_path as string) : undefined,
          cwd: typeof raw.cwd === 'string' ? (raw.cwd as string) : undefined,
        },
      };

    case 'SessionEnd':
      return {
        sessionId,
        event: {
          kind: 'sessionEnd',
          reason: typeof raw.reason === 'string' ? raw.reason : undefined,
        },
      };

    default:
      return null;
  }
}

// ── Installer wrappers: adapt sync signatures to async interface ──

function installHooks(_serverUrl: string, _authToken: string): Promise<void> {
  installerInstallHooks();
  return Promise.resolve();
}

function uninstallHooks(): Promise<void> {
  installerUninstallHooks();
  return Promise.resolve();
}

function areHooksInstalled(): Promise<boolean> {
  return Promise.resolve(installerAreHooksInstalled());
}

// ── The provider ──

export const codexProvider: HookProvider = {
  kind: 'hook',
  id: 'codex',
  displayName: 'Codex',
  protocolVersion: 1,

  normalizeHookEvent,

  installHooks,
  uninstallHooks,
  areHooksInstalled,

  formatToolStatus,
  // No Task-equivalent tool observed in real rollout files -- Codex doesn't spawn
  // sub-agent characters in v1.
  permissionExemptTools: new Set<string>(),
  subagentToolNames: new Set<string>(),
  // No clean read-vs-write split at the tool-name level (exec_command covers both
  // grep/cat-style reads and arbitrary mutation); default everything to "typing".
  readingTools: new Set<string>(),
  terminalNamePrefix: CODEX_TERMINAL_NAME_PREFIX,
  // usesCallerAssignedSessionId intentionally omitted (falsy): codex always
  // generates its own session id.

  getSessionDirs,
  sessionDirsAreWorkspaceScoped: false,
  getAllSessionRoots,
  getGlobalSessions,
  isAdoptableGlobalSession,
  sessionFilePattern: '*.jsonl',
  buildLaunchCommand,
  buildResumeCommand,
  resolveTranscriptPath,
};
