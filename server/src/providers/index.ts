/**
 * Provider registry: re-exports all bundled providers, plus shared helpers for
 * operating on all of them at once (install/uninstall hooks).
 *
 * Adding a new CLI provider:
 *   1. Create `server/src/providers/hook/<cli>/<cli>.ts` implementing HookProvider.
 *      (File-based and stream-based provider types will land when the first such
 *       provider ships.)
 *   2. Add an export line below, and add it to `bundledProviders`.
 *
 * The adapter (VS Code extension, standalone CLI, etc.) imports from here rather
 * than reaching into each provider directory directly.
 */

import type { HookProvider } from '../../../core/src/provider.js';
import type { AgentStateStore } from '../agentStateStore.js';
import type { AgentState } from '../types.js';
import { claudeProvider } from './hook/claude/claude.js';
import { copyHookScript as copyClaudeHookScript } from './hook/claude/claudeHookInstaller.js';
import { codexProvider } from './hook/codex/codex.js';
import { copyHookScript as copyCodexHookScript } from './hook/codex/codexHookInstaller.js';
import { cursorProvider } from './hook/cursor/cursor.js';
import { copyHookScript as copyCursorHookScript } from './hook/cursor/cursorHookInstaller.js';

export {
  claudeProvider,
  codexProvider,
  copyClaudeHookScript,
  copyCodexHookScript,
  copyCursorHookScript,
  cursorProvider,
};

/** Every bundled HookProvider, keyed by id. Pass to `new AgentRuntime(store,
 *  bundledProviders)` so hook events and external-session adoption work for any
 *  of them, not just Claude. */
export const bundledProviders: ReadonlyMap<string, HookProvider> = new Map([
  [claudeProvider.id, claudeProvider],
  [cursorProvider.id, cursorProvider],
  [codexProvider.id, codexProvider],
]);

/** Default provider id used when a caller doesn't specify one (e.g. auto-spawn,
 *  or callers written before multi-provider support). */
export const DEFAULT_PROVIDER_ID = 'claude';

/**
 * Whether the current window/surface can open this agent's terminal surface.
 * A running terminal can be focused directly; sessions observed from another
 * window (or detached from theirs, see AgentRuntime.detachAgent) can be
 * resumed into a newly-created local terminal when their provider supports
 * exact-session resume. Lives here (not in the VS Code adapter) because
 * AgentRuntime -- shared by VS Code and standalone -- needs it to compute
 * agentTerminalAvailability broadcasts; re-exported from
 * adapters/vscode/agentManager.ts for existing callers.
 */
export function canOpenAgentTerminal(agent: AgentState, agents: AgentStateStore): boolean {
  const owner =
    agent.terminalRef || agent.leadAgentId === undefined ? agent : agents.get(agent.leadAgentId) ?? agent;
  if (owner.terminalRef) return true;
  if (owner.sessionId.startsWith('pending-')) return false;
  const provider = bundledProviders.get(owner.providerId ?? DEFAULT_PROVIDER_ID) ?? claudeProvider;
  return !!provider.buildResumeCommand;
}

/**
 * Recover the provider for persistence records written before providerId was
 * included in AgentStateStore.persist(). Those records otherwise fall through
 * to the legacy Claude default on the next restore.
 */
export function inferProviderIdFromTranscriptPath(transcriptPath: string): string | undefined {
  const normalized = transcriptPath.replaceAll('\\', '/').toLowerCase();
  if (normalized.includes('/.codex/sessions/')) return codexProvider.id;
  if (normalized.includes('/.cursor/projects/')) return cursorProvider.id;
  return undefined;
}

/** Copy-hook-script function for each bundled provider, keyed by id -- same
 *  order/keys as bundledProviders. */
const copyHookScripts: ReadonlyMap<string, (root: string) => boolean> = new Map([
  [claudeProvider.id, copyClaudeHookScript],
  [cursorProvider.id, copyCursorHookScript],
  [codexProvider.id, copyCodexHookScript],
]);

/** Install hooks + copy hook scripts for every bundled provider. Best-effort per
 *  provider -- one provider's install failure never blocks the others. `root` is
 *  the extension path (VS Code) or package root (standalone CLI) that hook
 *  scripts are copied from (`<root>/dist/hooks/<id>-hook.js`). */
export async function installAllHooks(
  serverUrl: string,
  authToken: string,
  root: string,
): Promise<void> {
  for (const provider of bundledProviders.values()) {
    try {
      await provider.installHooks(serverUrl, authToken);
      const copyScript = copyHookScripts.get(provider.id);
      const copied = copyScript ? copyScript(root) : false;
      console.log(
        copied
          ? `[Pixel Agents] Hooks installed (${provider.id})`
          : `[Pixel Agents] Hooks NOT installed (${provider.id}), hook script missing`,
      );
    } catch (err) {
      console.error(`[Pixel Agents] Failed to install hooks (${provider.id}):`, err);
    }
  }
}

/** Uninstall hooks for every bundled provider. Best-effort per provider. */
export async function uninstallAllHooks(): Promise<void> {
  for (const provider of bundledProviders.values()) {
    try {
      await provider.uninstallHooks();
      console.log(`[Pixel Agents] Hooks uninstalled (${provider.id})`);
    } catch (err) {
      console.error(`[Pixel Agents] Failed to uninstall hooks (${provider.id}):`, err);
    }
  }
}
