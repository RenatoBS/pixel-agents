/**
 * Codex-specific constants. Kept separate from `server/src/constants.ts` so a
 * future single-provider `server/` build doesn't accidentally depend on Codex
 * unless Codex is the active provider.
 *
 * The Codex CLI (`codex`) supports a Claude-Code-compatible hooks system: a
 * `~/.codex/hooks.json` file shaped like `{ hooks: { EventName: [{ matcher, hooks: [{
 * type: "command", command, timeout }] }] } }`, with the same PascalCase event names
 * and stdin-JSON delivery Claude Code uses (verified against a real ~/.codex install).
 * Codex also has an older, simpler `notify` mechanism in config.toml -- a single
 * `agent-turn-complete` event delivered via argv -- but hooks.json is a strict
 * superset, so that's what we target.
 */

/** Output filename after esbuild compiles codex-hook.ts to CJS. */
export const CODEX_HOOK_SCRIPT_NAME = 'codex-hook.js';

/** Hook events to install in ~/.codex/hooks.json.
 *  Codex has no `Notification` event (unlike Claude) -- permission prompts and idle
 *  detection go through PermissionRequest and Stop respectively. */
export const CODEX_HOOK_EVENTS = [
  'SessionStart',
  'SessionEnd',
  'Stop',
  'PermissionRequest',
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'SubagentStart',
  'SubagentStop',
] as const;

/** Terminal name prefix used when launching Codex in VS Code.
 *  Used by the extension to match terminals to agents for adoption. */
export const CODEX_TERMINAL_NAME_PREFIX = 'Codex';
