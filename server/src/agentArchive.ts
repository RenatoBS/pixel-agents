/**
 * Shared read-side helper for the "Archived Characters" UI. Both VS Code and
 * standalone dispatchers call this to answer requestArchivedAgents -- it's
 * the single place that knows the ArchivedAgentSummary shape.
 */

import type { AgentStateStore } from './agentStateStore.js';
import { DEFAULT_PROVIDER_ID } from './providers/index.js';

export interface ArchivedAgentSummary {
  id: number;
  label?: string;
  folderName?: string;
  providerId: string;
  isExternal?: boolean;
  archivedAt: number;
}

/** Archived main agents currently in the store (see AgentStateStore.setArchived
 *  -- they stay in the Map, just marked). Never includes teammates/sub-agents:
 *  archiving is main-agent only. */
export function buildArchivedAgentSummaries(store: AgentStateStore): ArchivedAgentSummary[] {
  const summaries: ArchivedAgentSummary[] = [];
  for (const [id, agent] of store) {
    if (!agent.archived) continue;
    summaries.push({
      id,
      label: agent.label,
      folderName: agent.folderName,
      providerId: agent.providerId ?? DEFAULT_PROVIDER_ID,
      isExternal: agent.isExternal || undefined,
      archivedAt: agent.archivedAt ?? 0,
    });
  }
  return summaries;
}
