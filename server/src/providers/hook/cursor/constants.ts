/**
 * Cursor-specific constants. Kept separate from `server/src/constants.ts` so a
 * future single-provider `server/` build doesn't accidentally depend on Cursor
 * unless Cursor is the active provider.
 *
 * The Cursor CLI (`cursor-agent`) uses a hooks.json file at `~/.cursor/hooks.json`
 * (user-level) or `.cursor/hooks.json` (project-level) with a different event
 * naming convention than Claude Code (camelCase: `sessionStart`, `preToolUse`, ...).
 */

/** Output filename after esbuild compiles cursor-hook.ts to CJS. */
export const CURSOR_HOOK_SCRIPT_NAME = 'cursor-hook.js';

/** Hook events to install in ~/.cursor/hooks.json.
 *  Cursor uses camelCase event names (unlike Claude's PascalCase).
 *  These are the events we care about for pixel-agents visualization. */
export const CURSOR_HOOK_EVENTS = [
  'sessionStart',
  'sessionEnd',
  'stop',
  'preToolUse',
  'postToolUse',
  'postToolUseFailure',
  'beforeSubmitPrompt',
  'subagentStart',
  'subagentStop',
] as const;

/** Terminal name prefix used when launching Cursor Agent in VS Code.
 *  Used by the extension to match terminals to agents for adoption. */
export const CURSOR_TERMINAL_NAME_PREFIX = 'Cursor Agent';
