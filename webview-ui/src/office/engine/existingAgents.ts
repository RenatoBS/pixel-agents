// webview-ui/src/office/engine/existingAgents.ts
//
// Pure reconciliation for the `existingAgents` restore message. Extracted from
// useExtensionMessages so it can be unit-tested without React (mirrors
// officeCanvasCursor.ts). The deliberate e2e-over-unit policy forbids unit
// tests against the React message handler itself.
//
// The webview must handle BOTH orders in which the two restore messages arrive:
//   - existingAgents before layoutLoaded → buffer, flush on the next layoutLoaded
//   - layoutLoaded before existingAgents → layout + seats already built, add now
// Depending on layoutLoaded always arriving last stranded restored agents on any
// surface that sends layout first (e.g. the VS Code no-assets path), issue #334.

/** Per-agent seat metadata carried by the existingAgents message. */
export interface ExistingAgentMeta {
  palette?: number;
  hueShift?: number;
  seatId?: string;
}

/** An agent buffered until the layout (and its seats) has been built. */
export interface PendingAgent {
  id: number;
  palette?: number;
  hueShift?: number;
  seatId?: string;
  folderName?: string;
  isHeadless?: boolean;
  terminalAvailable?: boolean;
  providerId?: string;
  label?: string;
}

/** Minimal structural view of OfficeState this reconciler needs. */
export interface ExistingAgentsOffice {
  characters: { has: (id: number) => boolean };
  addAgent: (
    id: number,
    preferredPalette?: number,
    preferredHueShift?: number,
    preferredSeatId?: string,
    skipSpawnEffect?: boolean,
    folderName?: string,
    nearAgentId?: number,
    providerId?: string,
  ) => void;
  setHeadless: (id: number, headless: boolean) => void;
  setTerminalAvailable: (id: number, available: boolean) => void;
  setAgentLabel: (id: number, label: string | undefined) => void;
  setCharacterAppearance: (id: number, palette: number, hueShift: number) => void;
}

/**
 * Reconcile an `existingAgents` payload into the office. When the layout is
 * already built, agents are added immediately (skipping the matrix spawn effect,
 * as restored agents do) unless they already exist; otherwise they are pushed
 * onto `pending` to be flushed by the next `layoutLoaded`. Returns true if any
 * agent was added directly, so the caller can persist seat assignments.
 */
export function reconcileExistingAgents(
  os: ExistingAgentsOffice,
  incoming: number[],
  meta: Record<number, ExistingAgentMeta>,
  folderNames: Record<number, string>,
  layoutReady: boolean,
  pending: PendingAgent[],
  headlessAgents: Record<number, boolean> = {},
  providerIds: Record<number, string> = {},
  labels: Record<number, string> = {},
  terminalAvailability: Record<number, boolean> = {},
): boolean {
  let addedDirectly = false;
  for (const id of incoming) {
    const m = meta[id];
    const p: PendingAgent = {
      id,
      palette: m?.palette,
      hueShift: m?.hueShift,
      seatId: m?.seatId,
      folderName: folderNames[id],
      isHeadless: headlessAgents[id] === true,
      providerId: providerIds[id],
      label: labels[id],
      ...(terminalAvailability[id] !== undefined
        ? { terminalAvailable: terminalAvailability[id] }
        : {}),
    };
    if (layoutReady) {
      if (!os.characters.has(p.id)) {
        os.addAgent(
          p.id,
          p.palette,
          p.hueShift,
          p.seatId,
          true,
          p.folderName,
          undefined,
          p.providerId,
        );
        if (p.isHeadless) os.setHeadless(p.id, true);
        if (p.terminalAvailable !== undefined) {
          os.setTerminalAvailable(p.id, p.terminalAvailable);
        }
        if (p.label) os.setAgentLabel(p.id, p.label);
        addedDirectly = true;
      } else {
        // A buffered agentCreated can race ahead of existingAgents during a
        // webview reload. Apply persisted display fields even when the
        // character already exists, otherwise its temporary default palette
        // (and, on older broadcasts, name) wins over the saved state.
        if (p.palette !== undefined && p.hueShift !== undefined) {
          os.setCharacterAppearance(p.id, p.palette, p.hueShift);
        }
        if (p.label !== undefined) os.setAgentLabel(p.id, p.label);
        if (p.isHeadless) os.setHeadless(p.id, true);
        if (p.terminalAvailable !== undefined) {
          os.setTerminalAvailable(p.id, p.terminalAvailable);
        }
      }
    } else {
      pending.push(p);
    }
  }
  return addedDirectly;
}
