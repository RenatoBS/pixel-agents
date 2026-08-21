import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import type { PersistedAgent } from '../../core/src/schemas.js';
import type { ConfigNamespace } from './configPersistence.js';
import { LAYOUT_FILE_DIR, LAYOUT_FILE_POLL_INTERVAL_MS } from './constants.js';

export interface AgentStateWatcher {
  markOwnWrite(): void;
  dispose(): void;
}

function getAgentStateFilePath(namespace: ConfigNamespace): string {
  return path.join(os.homedir(), LAYOUT_FILE_DIR, `${namespace}-state.json`);
}

/**
 * Watch ~/.pixel-agents/<namespace>-state.json for changes written by a
 * DIFFERENT process -- another VS Code window on the same namespace (the
 * only case this exists for: standalone is a single process, and its
 * multiple browser tabs already share one in-memory AgentStateStore via the
 * WS broadcast, no file involved). Mirrors watchLayoutFile
 * (layoutPersistence.ts) point for point: hybrid fs.watch + polling,
 * markOwnWrite() to ignore this process's own writes.
 *
 * Reads only the `agents` array out of the file -- `seats` (the other field
 * FileStateAdapter persists there) isn't part of this sync; a merge for that
 * is a separate concern this slice doesn't touch.
 */
export function watchAgentStateFile(
  namespace: ConfigNamespace,
  onExternalChange: (agents: PersistedAgent[]) => void,
): AgentStateWatcher {
  const filePath = getAgentStateFilePath(namespace);
  let skipNextChange = false;
  let lastMtime = 0;
  let fsWatcher: fs.FSWatcher | null = null;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let disposed = false;

  try {
    if (fs.existsSync(filePath)) {
      lastMtime = fs.statSync(filePath).mtimeMs;
    }
  } catch {
    /* ignore */
  }

  function checkForChange(): void {
    if (disposed) return;
    try {
      if (!fs.existsSync(filePath)) return;
      const stat = fs.statSync(filePath);
      if (stat.mtimeMs <= lastMtime) return;
      lastMtime = stat.mtimeMs;

      if (skipNextChange) {
        skipNextChange = false;
        return;
      }

      const raw = fs.readFileSync(filePath, 'utf-8');
      const parsed = JSON.parse(raw) as { agents?: unknown };
      const agents = Array.isArray(parsed.agents) ? (parsed.agents as PersistedAgent[]) : [];
      console.log(`[Pixel Agents] External agent state change detected (${namespace})`);
      onExternalChange(agents);
    } catch (err) {
      console.error('[Pixel Agents] Error checking agent state file:', err);
    }
  }

  function startFsWatch(): void {
    if (disposed || fsWatcher) return;
    try {
      if (!fs.existsSync(filePath)) return;
      fsWatcher = fs.watch(filePath, () => {
        checkForChange();
      });
      fsWatcher.on('error', (err) => {
        // fs.watch can be unreliable on macOS (kqueue) and may hit inotify limits on Linux
        console.log(`[Pixel Agents] Agent state: fs.watch error: ${err.message}`);
        fsWatcher?.close();
        fsWatcher = null;
      });
    } catch {
      // File may not exist yet — polling will retry
    }
  }

  startFsWatch();

  pollTimer = setInterval(() => {
    if (disposed) return;
    if (!fsWatcher) {
      startFsWatch();
    }
    checkForChange();
  }, LAYOUT_FILE_POLL_INTERVAL_MS);

  return {
    markOwnWrite(): void {
      skipNextChange = true;
      try {
        if (fs.existsSync(filePath)) {
          lastMtime = fs.statSync(filePath).mtimeMs;
        }
      } catch {
        /* ignore */
      }
    },
    dispose(): void {
      disposed = true;
      fsWatcher?.close();
      fsWatcher = null;
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
    },
  };
}
