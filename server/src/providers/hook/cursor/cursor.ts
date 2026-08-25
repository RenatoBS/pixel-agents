import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { normalizeProjectPath } from '../../../../../core/src/normalizeProjectPath.js';
import type { AgentEvent, HookProvider } from '../../../../../core/src/provider.js';
import {
  BASH_COMMAND_DISPLAY_MAX_LENGTH,
  TASK_DESCRIPTION_DISPLAY_MAX_LENGTH,
} from '../../../constants.js';
import { CURSOR_TERMINAL_NAME_PREFIX } from './constants.js';
import {
  areHooksInstalled as installerAreHooksInstalled,
  installHooks as installerInstallHooks,
  uninstallHooks as installerUninstallHooks,
} from './cursorHookInstaller.js';

// ── formatToolStatus ──

export function formatToolStatus(toolName: string, input?: unknown): string {
  const inp = (input ?? {}) as Record<string, unknown>;
  const base = (p: unknown) => (typeof p === 'string' ? path.basename(p) : '');
  // Cursor tool names mostly match Claude's (Read/Edit/Write/Bash/Shell/Grep/Glob/Task),
  // with a few quirks (StrReplace instead of Edit, SemanticSearch, Shell instead of Bash).
  switch (toolName) {
    case 'Read':
      return `Reading ${base(inp.path ?? inp.file_path ?? inp.target_file)}`;
    case 'Edit':
    case 'StrReplace':
      return `Editing ${base(inp.path ?? inp.file_path ?? inp.target_file)}`;
    case 'Write':
    case 'Delete':
      return `Writing ${base(inp.path ?? inp.file_path)}`;
    case 'EditNotebook':
      return `Editing notebook`;
    case 'Shell':
    case 'Bash': {
      const cmd = (inp.command as string) || '';
      return `Running: ${cmd.length > BASH_COMMAND_DISPLAY_MAX_LENGTH ? cmd.slice(0, BASH_COMMAND_DISPLAY_MAX_LENGTH) + '…' : cmd}`;
    }
    case 'Glob':
      return 'Searching files';
    case 'Grep':
      return 'Searching code';
    case 'SemanticSearch':
      return 'Semantic search';
    case 'WebFetch':
      return 'Fetching web content';
    case 'WebSearch':
      return 'Searching the web';
    case 'Task':
    case 'Agent': {
      const desc = typeof inp.description === 'string' ? inp.description : '';
      return desc
        ? `Subtask: ${desc.length > TASK_DESCRIPTION_DISPLAY_MAX_LENGTH ? desc.slice(0, TASK_DESCRIPTION_DISPLAY_MAX_LENGTH) + '…' : desc}`
        : 'Running subtask';
    }
    case 'AskQuestion':
      return 'Waiting for your answer';
    case 'TodoWrite':
      return 'Updating todo list';
    case 'GenerateImage':
      return 'Generating image';
    case 'ReadLints':
      return 'Checking lints';
    default:
      return `Using ${toolName}`;
  }
}

// ── Session directories ──
//
// Cursor stores transcripts at
//   ~/.cursor/projects/<path-encoded>/agent-transcripts/<uuid>/<uuid>.jsonl
// where <path-encoded> is the workspace path run through the same
// non-alphanumeric -> '-' substitution Claude uses, MINUS the leading '-'
// that substitution leaves from the path's leading '/'. Claude's own
// directories keep that leading dash (~/.claude/projects/-Users-...); Cursor's
// never have one (~/.cursor/projects/Users-..., verified against a real
// ~/.cursor install: every non-numeric, non-special entry under
// ~/.cursor/projects/ starts with the drive/root segment, never a dash).
function normalizeCursorProjectPath(workspacePath: string): string {
  return normalizeProjectPath(workspacePath).replace(/^-+/, '');
}

function getSessionDirs(workspacePath: string): string[] {
  const dirName = normalizeCursorProjectPath(workspacePath);
  const projectDir = path.join(os.homedir(), '.cursor', 'projects', dirName, 'agent-transcripts');

  if (fs.existsSync(projectDir)) return [projectDir];

  // Fallback: case-insensitive match against siblings
  const projectsRoot = path.join(os.homedir(), '.cursor', 'projects');
  try {
    if (fs.existsSync(projectsRoot)) {
      const lower = dirName.toLowerCase();
      const match = fs.readdirSync(projectsRoot).find((c) => c.toLowerCase() === lower);
      if (match) return [path.join(projectsRoot, match, 'agent-transcripts')];
    }
  } catch {
    /* ignore */
  }

  return [projectDir];
}

/** Root that holds every Cursor session across all workspaces. Used by the
 *  global session scanner ("Watch All Sessions"). */
function getAllSessionRoots(): string[] {
  return [path.join(os.homedir(), '.cursor', 'projects')];
}

/** Cursor nests each transcript one level below the agent-transcripts dir:
 *  `<sessionDir>/<uuid>/<uuid>.jsonl`. Workspace scanners that only list
 *  `*.jsonl` in sessionDir itself never see these files. */
function listWorkspaceSessions(sessionDir: string): string[] {
  const sessions: string[] = [];
  try {
    for (const session of fs.readdirSync(sessionDir, { withFileTypes: true })) {
      if (!session.isDirectory()) continue;
      const transcriptPath = path.join(sessionDir, session.name, `${session.name}.jsonl`);
      if (fs.existsSync(transcriptPath)) sessions.push(transcriptPath);
    }
  } catch {
    // Missing or empty agent-transcripts dir is normal before the first Agent run.
  }
  return sessions;
}

function getGlobalSessions(): Array<{ transcriptPath: string; projectDir: string }> {
  const sessions: Array<{ transcriptPath: string; projectDir: string }> = [];
  for (const root of getAllSessionRoots()) {
    try {
      for (const project of fs.readdirSync(root, { withFileTypes: true })) {
        if (!project.isDirectory()) continue;
        const projectDir = path.join(root, project.name, 'agent-transcripts');
        for (const transcriptPath of listWorkspaceSessions(projectDir)) {
          sessions.push({ transcriptPath, projectDir });
        }
      }
    } catch {
      // A missing or changing session directory is normal during startup.
    }
  }
  return sessions;
}

/** Cursor's SessionStart hook doesn't ship transcript_path -- resolve it from the
 *  known layout (<dir>/<sessionId>/<sessionId>.jsonl) once the real session id
 *  arrives via the hook, so external-session adoption gets a real transcript
 *  instead of falling back to hooks-only mode when the file already exists. */
function resolveTranscriptPath(sessionId: string, cwd: string): string | undefined {
  for (const dir of getSessionDirs(cwd)) {
    const candidate = path.join(dir, sessionId, `${sessionId}.jsonl`);
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

function buildLaunchCommand(
  _sessionId: string,
  cwd: string,
  opts?: { bypassPermissions?: boolean },
): { command: string; args: string[]; env?: Record<string, string> } {
  // Cursor's CLI doesn't accept a caller-chosen session id -- it always generates
  // its own UUID (see HookProvider.usesCallerAssignedSessionId = false on this
  // provider). The extension discovers the new transcript via the SessionStart hook.
  const args = opts?.bypassPermissions ? ['--force'] : [];
  return { command: 'cursor-agent', args, env: { PWD: cwd } };
}

/** Reopen a Cursor Agent chat by the session id recorded in its transcript. */
function buildResumeCommand(
  sessionId: string,
  cwd: string,
): { command: string; args: string[]; env?: Record<string, string> } {
  return { command: 'cursor-agent', args: ['--resume', sessionId], env: { PWD: cwd } };
}

// ── normalizeHookEvent ──
//
// Cursor hook payload schema (from https://cursor.com/docs and stdin samples):
//   {
//     hook_event_name: "preToolUse",  // camelCase event
//     session_id: "uuid",
//     conversation_id?: string,
//     tool_name?: string,
//     tool_input?: {...},
//     generation_id?: string,
//     workspace_roots?: string[],
//     ...
//   }
//
// We accept both camelCase and PascalCase event names defensively because Cursor's
// docs sometimes use PascalCase (legacy) and the actual stdin sometimes includes both.

function normalizeHookEvent(
  raw: Record<string, unknown>,
): { sessionId: string; event: AgentEvent } | null {
  const rawEvent = raw.hook_event_name;
  const sessionId = raw.session_id ?? raw.conversation_id;
  if (typeof rawEvent !== 'string' || typeof sessionId !== 'string') return null;

  // Normalize event name to lowercase-first form (camelCase → PascalCase-ignore).
  const eventName = rawEvent.charAt(0).toLowerCase() + rawEvent.slice(1);

  switch (eventName) {
    case 'preToolUse':
    case 'beforeShellExecution':
    case 'beforeMCPExecution':
    case 'beforeReadFile': {
      const toolName = typeof raw.tool_name === 'string' ? raw.tool_name : 'Shell';
      const toolInput =
        typeof raw.tool_input === 'object' && raw.tool_input !== null
          ? (raw.tool_input as Record<string, unknown>)
          : (raw as Record<string, unknown>);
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

    case 'postToolUse':
    case 'postToolUseFailure':
    case 'afterShellExecution':
    case 'afterMCPExecution':
    case 'afterFileEdit':
      return { sessionId, event: { kind: 'toolEnd', toolId: 'current' } };

    case 'stop':
      return { sessionId, event: { kind: 'turnEnd' } };

    case 'beforeSubmitPrompt':
    case 'userPromptSubmit':
      // No normalized kind for user prompts (matches Claude's provider); silently ignore.
      return null;

    case 'subagentStart': {
      const agentType = typeof raw.subagent_type === 'string' ? raw.subagent_type : 'subagent';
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

    case 'subagentStop':
      return {
        sessionId,
        event: { kind: 'subagentEnd', parentToolId: 'current', toolId: 'current' },
      };

    case 'sessionStart': {
      // Cursor doesn't ship transcript_path; derive cwd from workspace_roots[0] when present.
      const workspaceRoots = raw.workspace_roots;
      const cwdFromRoots =
        Array.isArray(workspaceRoots) && typeof workspaceRoots[0] === 'string'
          ? (workspaceRoots[0] as string)
          : undefined;
      const cwd = typeof raw.cwd === 'string' ? (raw.cwd as string) : cwdFromRoots;
      return {
        sessionId,
        event: {
          kind: 'sessionStart',
          source: typeof raw.source === 'string' ? raw.source : undefined,
          cwd,
        },
      };
    }

    case 'sessionEnd':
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

export const cursorProvider: HookProvider = {
  kind: 'hook',
  id: 'cursor',
  displayName: 'Cursor',
  protocolVersion: 1,

  normalizeHookEvent,

  installHooks,
  uninstallHooks,
  areHooksInstalled,

  formatToolStatus,
  // Cursor doesn't have the same permission-exempt notion as Claude; Task is still
  // used for subagents though.
  permissionExemptTools: new Set(['Task', 'AskQuestion']),
  subagentToolNames: new Set(['Task']),
  // No clean read-vs-write split observed in Cursor's tool names beyond what
  // Claude already covers; default everything to the "typing" animation.
  readingTools: new Set<string>(),
  terminalNamePrefix: CURSOR_TERMINAL_NAME_PREFIX,
  // usesCallerAssignedSessionId intentionally omitted (falsy): cursor-agent
  // always generates its own session id.

  getSessionDirs,
  getAllSessionRoots,
  getGlobalSessions,
  listWorkspaceSessions,
  sessionFilePattern: '*.jsonl',
  buildLaunchCommand,
  buildResumeCommand,
  resolveTranscriptPath,
};
