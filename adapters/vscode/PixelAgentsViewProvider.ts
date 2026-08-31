import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';

import type { StateAdapter } from '../../core/src/adapter.js';
import { DEFAULT_ZOOM, ZOOM_MAX, ZOOM_MIN } from '../../core/src/constants.js';
import type { PersistedAgent } from '../../core/src/schemas.js';
import { buildArchivedAgentSummaries } from '../../server/src/agentArchive.js';
import * as agentCandidates from '../../server/src/agentCandidates.js';
import { buildAgentDiagnostics } from '../../server/src/agentDiagnostics.js';
import { AgentRuntime } from '../../server/src/agentRuntime.js';
import type { AgentStateWatcher } from '../../server/src/agentStatePersistence.js';
import { watchAgentStateFile } from '../../server/src/agentStatePersistence.js';
import { AgentStateStore } from '../../server/src/agentStateStore.js';
import {
  buildAgentSummaryMarkdown,
  buildAgentTranscriptMarkdown,
} from '../../server/src/agentSummary.js';
import type {
  LoadedAssets,
  LoadedCharacterSprites,
  LoadedPetSprites,
} from '../../server/src/assetLoader.js';
import {
  loadCarpetTiles,
  loadDefaultLayout,
  loadFloorTiles,
  loadWallTiles,
  sendAssetsToWebview,
  sendCarpetTilesToWebview,
  sendCharacterSpritesToWebview,
  sendFloorTilesToWebview,
  sendPetSpritesToWebview,
  sendWallTilesToWebview,
} from '../../server/src/assetLoader.js';
import { loadAllCharacters, loadAllFurniture, loadAllPets } from '../../server/src/assetReload.js';
import { readConfig, writeConfig } from '../../server/src/configPersistence.js';
import { DEFAULT_MAX_CONTEXT_TOKENS, HUE_SHIFT_MAX_DEG, PALETTE_COUNT } from '../../server/src/constants.js';
import { setFolderNameResolver, setTerminalAdapter } from '../../server/src/fileWatcher.js';
import type { LayoutWatcher } from '../../server/src/layoutPersistence.js';
import {
  readLayoutFromFile,
  watchLayoutFile,
  writeLayoutToFile,
} from '../../server/src/layoutPersistence.js';
import { PathSet } from '../../server/src/pathKey.js';
import {
  bundledProviders,
  claudeProvider,
  inferProviderIdFromTranscriptPath,
  installAllHooks,
  uninstallAllHooks,
} from '../../server/src/providers/index.js';
import { PixelAgentsServer } from '../../server/src/server.js';
import { isMainAgent } from '../../server/src/teamUtils.js';
import type { AgentState } from '../../server/src/types.js';
import {
  canOpenAgentTerminal,
  DEFAULT_PROVIDER_ID,
  getProjectDirPath,
  launchNewTerminal,
  restoreAgents,
  sendCurrentAgentStatuses,
  sendExistingAgents,
  sendLayout,
} from './agentManager.js';
import { tryOpenCompanionConversation } from './companionExtensions.js';
import {
  CONFIG_KEY_AUTO_SHOW_PANEL,
  CONFIG_KEY_AUTO_SPAWN_AGENT,
  GLOBAL_KEY_ALWAYS_SHOW_LABELS,
  GLOBAL_KEY_DEFAULT_ZOOM,
  GLOBAL_KEY_GHOST_HEADLESS_AGENTS,
  GLOBAL_KEY_HOOKS_ENABLED,
  GLOBAL_KEY_HOOKS_INFO_SHOWN,
  GLOBAL_KEY_LAST_SEEN_VERSION,
  GLOBAL_KEY_SHOW_AREAS,
  GLOBAL_KEY_SOUND_ENABLED,
  GLOBAL_KEY_WATCH_ALL_SESSIONS,
  LAYOUT_REVISION_KEY,
} from './constants.js';
import { VscodeTerminalAdapter } from './vscodeTerminalAdapter.js';

/** Cap on the pending-broadcast queue. If we exceed this, something has gone
 *  wrong (webviewReady never arriving) — log and drop the oldest. */
const MAX_PENDING_BROADCASTS = 1_000;

export class PixelAgentsViewProvider implements vscode.WebviewViewProvider {
  store = new AgentStateStore();
  webviewView: vscode.WebviewView | undefined;

  // Webview iframe takes ~hundreds of ms to load the React app and attach
  // message handlers. Broadcasts that fire in this window are otherwise lost
  // (webview.postMessage delivers to a window without an active listener).
  // Buffer them here and flush on `webviewReady`. Without this, on slow CI
  // runners hook events that arrive during iframe init (mock-claude scenarios
  // start writing within ~3 s of agent spawn) silently never reach the UI.
  private isWebviewReady = false;
  private pendingBroadcasts: Array<Record<string, unknown>> = [];

  // Shared agent lifecycle core (timer Maps, scanners, hook handler, dismissal tracker)
  private runtime: AgentRuntime;

  // Global session scanning dismissal tracking
  private globalDismissedFiles = new Set<string>();

  // Bundled default layout (loaded from assets/default-layout.json)
  defaultLayout: Record<string, unknown> | null = null;

  // Root path of bundled assets (set once on first load)
  private assetsRoot: string | null = null;

  // Character sprites are loaded asynchronously. Retain their count so the
  // same palette validation used by the standalone host also accepts external
  // sprite packs in the VS Code host.
  private characterPaletteCount: number | undefined;

  // Cross-window layout sync
  layoutWatcher: LayoutWatcher | null = null;

  // Cross-window agent state sync (identity/lifecycle only -- see
  // server/src/agentStatePersistence.ts). Standalone doesn't need this: it's
  // a single process, and its browser tabs already share one in-memory
  // AgentStateStore via the WS broadcast.
  private agentStateWatcher: AgentStateWatcher | null = null;

  // Pixel Agents Server (hook event reception)
  private pixelAgentsServer: PixelAgentsServer | null = null;
  private adapter: StateAdapter;

  // Auto-spawn guard: ensures the startup spawn fires at most once per VS Code
  // session, even though webviewReady fires on every panel focus.
  private autoSpawnAttempted = false;

  constructor(
    private readonly context: vscode.ExtensionContext,
    adapter: StateAdapter,
  ) {
    this.adapter = adapter;
    this.store.setAdapter(this.adapter);
    // Namespace is always 'vscode' here -- see extension.ts's FileStateAdapter
    // construction; this class only ever runs inside the VS Code adapter.
    this.agentStateWatcher = watchAgentStateFile('vscode', (persisted) => {
      this.applyExternalAgentStateChange(persisted);
    });
    this.store.onPersisted = () => this.agentStateWatcher?.markOwnWrite();
    this.store.on('agentAdded', (id, agent) => {
      // A restore (or a cross-window sync materializing a foreign agent) can
      // store.set() an agent that's ALREADY archived -- it still needs to be
      // in the Map (knownJsonlFiles/dedup, requestArchivedAgents), but must
      // never flash into the office as a visible character. Only
      // unarchiveAgent() (agentUnarchived event) is allowed to reveal it.
      // Bug this fixes: on a fresh restore, EVERY archived entry used to fire
      // this broadcast unconditionally -- existingAgents (sent right after,
      // correctly filtered) only ever ADDS ids, never prunes, so the ghost
      // characters stuck around until something else happened to remove
      // them. A later webviewReady in the SAME process masked it (store.has
      // already true, restoreAgents skips the store.set() that triggers
      // this), which is why "minimize and reopen" looked like it self-fixed.
      if (agent.archived) return;
      this.sendOrBuffer({
        type: 'agentCreated',
        id,
        folderName: agent.folderName,
        isExternal: agent.isExternal || undefined,
        isTeammate: agent.leadAgentId !== undefined || undefined,
        teammateName: agent.agentName,
        parentAgentId: agent.leadAgentId,
        teamName: agent.teamName,
        hooksOnly: agent.hooksOnly || undefined,
        terminalAvailable: canOpenAgentTerminal(agent, this.store),
        palette: agent.palette,
        hueShift: agent.hueShift,
        providerId: agent.providerId,
        label: agent.label,
      });
    });
    this.store.on('agentRemoved', (id) => {
      this.sendOrBuffer({ type: 'agentClosed', id });
    });
    // Archiving keeps the closeAgent/agentClosed contract unchanged from the
    // webview's perspective -- the character disappears the same way a real
    // removal always did. Only the server-side identity handling differs
    // (kept, not deleted -- see AgentStateStore.setArchived).
    this.store.on('agentArchived', (id) => {
      this.sendOrBuffer({ type: 'agentClosed', id });
    });
    this.store.on('agentUnarchived', (id, agent) => {
      this.sendOrBuffer({
        type: 'agentUnarchived',
        id,
        folderName: agent.folderName,
        isExternal: agent.isExternal || undefined,
        terminalAvailable: canOpenAgentTerminal(agent, this.store),
        palette: agent.palette,
        hueShift: agent.hueShift,
        providerId: agent.providerId,
        label: agent.label,
      });
    });
    this.store.on('broadcast', (message) => {
      this.sendOrBuffer(message);
    });

    setTerminalAdapter(new VscodeTerminalAdapter());

    // Map an external agent's cwd/projectDir to its WorkspaceFolder.name — the
    // identity areaMappings is keyed on — so in-area seat placement works. Multi-root only.
    setFolderNameResolver(({ cwd, projectDir }) => {
      const folders = vscode.workspace.workspaceFolders;
      if (!folders || folders.length <= 1) return undefined;
      // Prefer a real cwd: most specific containing folder wins (nested folders).
      if (cwd) {
        const owning = folders
          .filter((f) => cwd === f.uri.fsPath || cwd.startsWith(f.uri.fsPath + path.sep))
          .sort((a, b) => b.uri.fsPath.length - a.uri.fsPath.length)[0];
        if (owning) return owning.name;
      }
      // External sessions expose only the hashed projectDir. Match a folder's own hash,
      // allowing a `<hash>-<subpath>` prefix so subdirectory sessions still resolve.
      if (projectDir) {
        const target = path.basename(projectDir);
        const hashOf = (fsPath: string): string => {
          try {
            return path.basename(getProjectDirPath(fsPath));
          } catch {
            return '';
          }
        };
        const owning = folders
          .map((f) => ({ f, hash: hashOf(f.uri.fsPath) }))
          .filter(
            ({ hash }) => hash.length > 0 && (target === hash || target.startsWith(`${hash}-`)),
          )
          .sort((a, b) => b.hash.length - a.hash.length)[0];
        if (owning) return owning.f.name;
      }
      return undefined;
    });

    // Create shared runtime (owns timer Maps, scanners, hook handler, dismissal tracker)
    this.runtime = new AgentRuntime(this.store, bundledProviders);
    this.runtime.setLifecycleCallbacks({
      onPendingLaunchReconciled: (agent) => {
        void this.revealAgentConversation(agent, true);
      },
    });

    this.initServer();
  }

  /** Open this agent's native conversation UI. Cursor/Codex may still have a
   *  pending-* session id; reveal the companion UI anyway so Open extension
   *  never dumps the user into the CLI terminal. */
  private async revealAgentConversation(
    agent: AgentState,
    fallbackToTerminal: boolean,
  ): Promise<boolean> {
    const providerId =
      agent.providerId ??
      inferProviderIdFromTranscriptPath(agent.jsonlFile) ??
      DEFAULT_PROVIDER_ID;
    if (!agent.providerId) {
      agent.providerId = providerId;
      this.store.persist();
    }
    if (agent.sessionId.startsWith('pending-')) {
      const opened = await tryOpenCompanionConversation(providerId, 'new');
      if (!opened && fallbackToTerminal) this.showAgentTerminal(agent);
      return opened;
    }
    const opened = await tryOpenCompanionConversation(providerId, 'focus', agent.sessionId);
    if (!opened && fallbackToTerminal) this.showAgentTerminal(agent);
    return opened;
  }

  private get extensionUri(): vscode.Uri {
    return this.context.extensionUri;
  }

  private get webview(): vscode.Webview | undefined {
    return this.webviewView?.webview;
  }

  /** Post a message to the webview, or buffer it if the iframe isn't ready
   *  yet. Drops silently when no view exists at all (matches prior behavior).
   *  Flushed by the `webviewReady` handler in resolveWebviewView. */
  private sendOrBuffer(message: Record<string, unknown>): void {
    const wv = this.webview;
    if (!wv) return;
    if (this.isWebviewReady) {
      wv.postMessage(message);
      return;
    }
    if (this.pendingBroadcasts.length >= MAX_PENDING_BROADCASTS) {
      console.warn(
        `[Pixel Agents] Webview buffer overflow (${MAX_PENDING_BROADCASTS}). webviewReady never arrived — dropping oldest message.`,
      );
      this.pendingBroadcasts.shift();
    }
    this.pendingBroadcasts.push(message);
  }

  /** Reveal the agent's integrated terminal, or its lead's when this agent is a teammate. */
  private showAgentTerminal(agent: AgentState): void {
    this.prepareAgentTerminal(agent)?.show();
  }

  /** The state that owns this agent's terminal (the Lead for teammates). */
  private resolveTerminalOwner(agent: AgentState): AgentState | undefined {
    if (agent.terminalRef) return agent;
    if (agent.leadAgentId !== undefined) {
      return this.store.get(agent.leadAgentId);
    }
    return undefined;
  }

  /**
   * Return a terminal already prepared for the exact agent session. Codex
   * terminal names are not session identifiers, so a terminal restored by VS
   * Code must receive `codex resume <sessionId>` once before we focus or move it.
   */
  private prepareAgentTerminal(agent: AgentState): vscode.Terminal | undefined {
    const owner = this.resolveTerminalOwner(agent) ?? agent;
    let terminal = owner.terminalRef;
    if (!terminal) {
      terminal = this.createResumedTerminal(owner);
    }
    if (!terminal || !owner.needsTerminalResume) return terminal;

    const provider = bundledProviders.get(owner.providerId ?? DEFAULT_PROVIDER_ID);
    const resume =
      owner.sessionId.startsWith('pending-') || !provider?.buildResumeCommand
        ? undefined
        : provider.buildResumeCommand(owner.sessionId, owner.workingDirectory ?? owner.projectDir);
    if (!resume) return terminal;

    terminal.sendText([resume.command, ...resume.args].join(' '));
    owner.needsTerminalResume = false;
    return terminal;
  }

  /**
   * A session found through Watch All Sessions belongs to another VS Code
   * window, so it has no Terminal object in this extension host. Recreate the
   * matching CLI session locally rather than hiding Focus/Open-in-tab after a
   * reload, an additional window, or an externally spawned agent.
   */
  private createResumedTerminal(agent: AgentState): vscode.Terminal | undefined {
    if (agent.sessionId.startsWith('pending-')) return undefined;
    const provider = bundledProviders.get(agent.providerId ?? DEFAULT_PROVIDER_ID) ?? claudeProvider;
    const cwd =
      agent.workingDirectory ??
      vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ??
      agent.projectDir;
    const resume = provider.buildResumeCommand?.(agent.sessionId, cwd);
    if (!resume) return undefined;

    const index = this.store.nextTerminalIndex.current++;
    const terminal = vscode.window.createTerminal({
      name: `${provider.terminalNamePrefix ?? 'Agent'} #${index}`,
      cwd,
      env: resume.env,
    });
    terminal.sendText([resume.command, ...resume.args].join(' '));
    agent.terminalRef = terminal;
    agent.isExternal = false;
    agent.needsTerminalResume = false;
    this.store.persist();
    return terminal;
  }

  /**
   * Move the agent's integrated terminal (the live Claude/Cursor/Codex CLI)
   * into an editor-area tab, so it sits alongside file tabs instead of the
   * bottom panel. `workbench.action.terminal.moveToEditor` acts on whichever
   * terminal is currently active, so the terminal is shown/focused first.
   *
   * When `toRightGroup` is set, the freshly-moved editor tab is then pushed
   * into a new editor group on the right (`workbench.action.moveEditorToRightGroup`)
   * instead of staying in the main editor area.
   */
  private async openAgentTerminalInEditorTab(
    agent: AgentState,
    toRightGroup = false,
  ): Promise<void> {
    const terminal = this.prepareAgentTerminal(agent);
    if (!terminal) return;
    terminal.show();
    await vscode.commands.executeCommand('workbench.action.terminal.moveToEditor');
    if (toRightGroup) {
      await vscode.commands.executeCommand('workbench.action.moveEditorToRightGroup');
    }
  }

  /**
   * Open generated markdown (agent summary / history) as a RENDERED preview
   * rather than raw source -- these are reports to read, not files to edit.
   *
   * The document is written to a temp file rather than opened untitled: the
   * preview tab takes its name from the document, so an untitled doc would show
   * up as "Preview Untitled-1" with nothing identifying the agent. Reusing one
   * path per (agent, kind) also means reopening a report replaces its own tab
   * instead of stacking a new one each time.
   */
  private async showMarkdownPreview(
    markdown: string | null,
    agentId: number,
    kind: 'summary' | 'history',
  ): Promise<void> {
    if (!markdown) return;
    const agent = this.store.get(agentId);
    const name = (agent?.label || agent?.agentName || `Agent ${agentId}`).replace(
      /[^\w.\- ]+/g,
      '_',
    );
    const dir = path.join(os.tmpdir(), 'pixel-agents-reports');
    const file = path.join(dir, `${name} — ${kind}.md`);
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(file, markdown, 'utf-8');
    } catch (err) {
      console.error('[Pixel Agents] Failed to write markdown report:', err);
      return;
    }
    await vscode.commands.executeCommand(
      'markdown.showPreview',
      vscode.Uri.file(file),
      vscode.ViewColumn.One,
    );
  }

  private initServer(): void {
    this.pixelAgentsServer = new PixelAgentsServer();
    this.pixelAgentsServer.onHookEvent((providerId, event) => {
      this.runtime.handleHookEvent(providerId, event);
    });

    this.pixelAgentsServer
      .start({ store: this.store, embedded: true })
      .then((config) => {
        // Server always starts regardless of hooks-enabled state.
        // It's the foundation for WebSocket transport and health monitoring.
        // Only hook installation/script-copy is gated by the toggle.
        const hooksEnabled = this.adapter.getSetting<boolean>(GLOBAL_KEY_HOOKS_ENABLED, true);
        this.runtime.hooksEnabled.current = hooksEnabled;
        if (hooksEnabled) {
          void installAllHooks(
            `http://127.0.0.1:${config.port}`,
            config.token,
            this.context.extensionPath,
          );
        }
        console.log(`[Pixel Agents] Server: ready on port ${config.port}`);
      })
      .catch((e) => {
        console.error(`[Pixel Agents] Failed to start server: ${e}`);
      });
  }

  resolveWebviewView(webviewView: vscode.WebviewView) {
    this.webviewView = webviewView;
    // Fresh iframe; any prior buffer is for the destroyed iframe and obsolete
    // (the `webviewReady` handler resends current state via restoreAgents +
    // sendCurrentAgentStatuses + asset loaders).
    this.isWebviewReady = false;
    this.pendingBroadcasts = [];
    webviewView.webview.options = { enableScripts: true };
    webviewView.webview.html = getWebviewContent(webviewView.webview, this.extensionUri);

    webviewView.webview.onDidReceiveMessage(async (message) => {
      if (message.type === 'launchAgent') {
        const providerId = (message.providerId as string | undefined) ?? DEFAULT_PROVIDER_ID;
        const prevAgentIds = new Set(this.store.keys());
        // Always spawn the tracked CLI so a character appears immediately.
        // Keep the terminal hidden while we try the companion conversation UI;
        // if that UI is missing, reveal the terminal instead.
        await launchNewTerminal(
          this.store.nextAgentId,
          this.store.nextTerminalIndex,
          this.store,
          this.runtime.activeAgentId,
          this.runtime.knownJsonlFiles,
          this.runtime.fileWatchers,
          this.runtime.pollingTimers,
          this.runtime.waitingTimers,
          this.runtime.permissionTimers,
          this.runtime.jsonlPollTimers,
          this.runtime.projectScanTimer,
          () => this.store.persist(),
          message.folderPath as string | undefined,
          message.bypassPermissions as boolean | undefined,
          true,
          providerId,
          message.label as string | undefined,
          message.palette as number | undefined,
          message.hueShift as number | undefined,
        );
        const launched: AgentState[] = [];
        for (const [id, agent] of this.store) {
          if (!prevAgentIds.has(id)) {
            this.runtime.registerAgent(agent.sessionId, id);
            launched.push(agent);
          }
        }
        // Claude already has its session id at spawn. Cursor/Codex still have a
        // pending-* placeholder; reveal the companion UI anyway (Composer /
        // Codex panel) rather than the CLI terminal.
        for (const agent of launched) {
          const opened = await this.revealAgentConversation(agent, false);
          if (!opened && !agent.sessionId.startsWith('pending-')) {
            this.showAgentTerminal(agent);
          }
        }
      } else if (message.type === 'focusAgent') {
        const agent = this.store.get(message.id);
        if (agent) {
          // A normal character click only selects/follows the character in the
          // canvas. It deliberately sends no focus request. Treat an omitted
          // target from an older webview the same way, rather than opening a
          // companion extension (which previously defaulted to Claude).
          if (!message.target) return;
          if (message.target === 'editorTab') {
            await this.openAgentTerminalInEditorTab(agent);
            return;
          }
          if (message.target === 'editorTabRight') {
            await this.openAgentTerminalInEditorTab(agent, true);
            return;
          }
          if (message.target === 'conversation') {
            // Legacy persisted agents may predate providerId. Infer it from
            // their transcript before revealing a companion UI so a Codex or
            // Cursor conversation never falls through to Claude.
            const opened = await this.revealAgentConversation(agent, false);
            if (opened) return;
          }
          this.showAgentTerminal(agent);
        }
      } else if (message.type === 'closeAgent') {
        const agent = this.store.get(message.id);
        if (agent) {
          // Archiving is main-agent only (decision: teammates/sub-agents keep
          // today's lifecycle, governed by their team, not by the user
          // closing them individually from Pixel Agents).
          if (isMainAgent(agent)) {
            // Capture the terminal BEFORE archiving: archiveAgent() clears
            // agent.terminalRef itself (so a later onDidCloseTerminal never
            // mistakes this dispose() for a terminal dying on its own), so
            // `agent.terminalRef` is gone by the time this call returns.
            const terminal = agent.terminalRef;
            this.runtime.archiveAgent(message.id);
            terminal?.dispose();
          } else if (agent.terminalRef) {
            agent.terminalRef.dispose();
          } else {
            // External teammate/sub-agent -- remove from tracking and dismiss
            // the file so the external scanner doesn't re-adopt it.
            this.runtime.dismissalTracker.dismiss(agent.jsonlFile);
            this.runtime.removeAgent(message.id);
          }
        }
      } else if (message.type === 'setAgentLabel') {
        const agent = this.store.get(message.id);
        if (agent) {
          const raw = typeof message.label === 'string' ? message.label.trim() : '';
          agent.label = raw || undefined;
          this.store.markDirty(message.id);
          this.store.persist();
          this.store.broadcast({ type: 'agentLabel', id: message.id, label: agent.label ?? '' });
        }
      } else if (message.type === 'setAgentProvider') {
        const agent = this.store.get(message.id);
        const providerId = typeof message.providerId === 'string' ? message.providerId : undefined;
        if (agent && providerId) {
          agent.providerId = providerId;
          this.store.markDirty(message.id);
          this.store.persist();
          this.store.broadcast({ type: 'agentProvider', id: message.id, providerId });
        }
      } else if (message.type === 'saveAgentSeats') {
        // Store seat assignments separately, but mirror visual choices into
        // AgentState as well. Restore emits agentCreated before the saved-seat
        // payload is reconciled, and without this mirror that first event uses
        // a default appearance and can overwrite the user's chosen one.
        const seats = message.seats as Record<
          string,
          { palette?: number; hueShift?: number; seatId?: string }
        >;
        const paletteCount = this.characterPaletteCount ?? PALETTE_COUNT;
        for (const [idString, meta] of Object.entries(seats)) {
          const agent = this.store.get(Number(idString));
          if (!agent) continue;
          if (
            meta.palette !== undefined &&
            Number.isInteger(meta.palette) &&
            meta.palette >= 0 &&
            meta.palette < paletteCount
          ) {
            agent.palette = meta.palette;
            this.store.markDirty(agent.id);
          }
          if (
            meta.hueShift !== undefined &&
            Number.isInteger(meta.hueShift) &&
            meta.hueShift >= 0 &&
            meta.hueShift <= HUE_SHIFT_MAX_DEG
          ) {
            agent.hueShift = meta.hueShift;
            this.store.markDirty(agent.id);
          }
        }
        console.log(`[Pixel Agents] State: saveAgentSeats:`, JSON.stringify(seats));
        this.adapter.saveSeats(seats);
        this.store.persist();
      } else if (message.type === 'saveLayout') {
        this.layoutWatcher?.markOwnWrite();
        writeLayoutToFile(message.layout as Record<string, unknown>);
      } else if (message.type === 'setSoundEnabled') {
        this.adapter.setSetting(GLOBAL_KEY_SOUND_ENABLED, message.enabled);
      } else if (message.type === 'setLastSeenVersion') {
        this.adapter.setSetting(GLOBAL_KEY_LAST_SEEN_VERSION, message.version as string);
      } else if (message.type === 'setAlwaysShowLabels') {
        this.adapter.setSetting(GLOBAL_KEY_ALWAYS_SHOW_LABELS, message.enabled);
      } else if (message.type === 'setDefaultZoom') {
        const value = message.value as number;
        if (typeof value === 'number' && Number.isFinite(value)) {
          this.adapter.setSetting(
            GLOBAL_KEY_DEFAULT_ZOOM,
            Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, value)),
          );
        }
      } else if (message.type === 'setGhostHeadlessAgents') {
        this.adapter.setSetting(GLOBAL_KEY_GHOST_HEADLESS_AGENTS, message.enabled);
      } else if (message.type === 'setHooksEnabled') {
        const enabled = message.enabled as boolean;
        this.adapter.setSetting(GLOBAL_KEY_HOOKS_ENABLED, enabled);
        this.runtime.hooksEnabled.current = enabled;
        if (enabled) {
          const serverConfig = this.pixelAgentsServer?.getConfig();
          void installAllHooks(
            serverConfig ? `http://127.0.0.1:${serverConfig.port}` : '',
            serverConfig?.token ?? '',
            this.context.extensionPath,
          );
          console.log('[Pixel Agents] Hooks enabled by user');
        } else {
          void uninstallAllHooks();
          console.log('[Pixel Agents] Hooks disabled by user');
        }
      } else if (message.type === 'setHooksInfoShown') {
        this.adapter.setSetting(GLOBAL_KEY_HOOKS_INFO_SHOWN, true);
      } else if (message.type === 'setShowAreas') {
        const enabled = message.enabled as boolean;
        this.adapter.setSetting(GLOBAL_KEY_SHOW_AREAS, enabled);
      } else if (message.type === 'saveAreaMappings') {
        const mappings = message.mappings as Record<string, string[]>;
        const cfg = readConfig();
        cfg.vscode.areaMappings = mappings;
        writeConfig(cfg);
      } else if (message.type === 'setWatchAllSessions') {
        const enabled = message.enabled as boolean;
        this.adapter.setSetting(GLOBAL_KEY_WATCH_ALL_SESSIONS, enabled);
        this.runtime.watchAllSessions.current = enabled;
        if (enabled) {
          // Clear only toggle-specific dismissals so global agents can be re-adopted
          for (const file of this.globalDismissedFiles) {
            this.runtime.dismissalTracker.clearDismissal(file);
          }
          this.globalDismissedFiles.clear();
        } else {
          // Remove all external agents not from the current workspace folders.
          // PathSet: an agent adopted via hooks carries the CLI's own spelling of
          // the project dir, which differs from VS Code's by drive-letter case on
          // Windows. One dir per bundled provider per folder, so a Cursor/Codex
          // agent in the workspace isn't mistaken for a global one and removed.
          const workspaceDirs = new PathSet();
          for (const folder of vscode.workspace.workspaceFolders ?? []) {
            for (const provider of bundledProviders.values()) {
              const dir = getProjectDirPath(folder.uri.fsPath, provider.id);
              if (dir) workspaceDirs.add(dir);
            }
          }
          const toRemove: number[] = [];
          for (const [id, agent] of this.store) {
            if (agent.isExternal && !workspaceDirs.has(agent.projectDir)) {
              toRemove.push(id);
            }
          }
          for (const id of toRemove) {
            const agent = this.store.get(id);
            if (agent) {
              this.runtime.dismissalTracker.dismiss(agent.jsonlFile);
              this.globalDismissedFiles.add(agent.jsonlFile);
              this.runtime.knownJsonlFiles.delete(agent.jsonlFile);
            }
            this.runtime.removeAgent(id);
          }
        }
      } else if (message.type === 'webviewReady') {
        // Flush any messages buffered while the iframe was loading. Mark
        // ready BEFORE flush so re-entrant broadcasts (triggered by handlers
        // below) go directly. Order is preserved: buffered first, new second.
        this.isWebviewReady = true;
        const buffered = this.pendingBroadcasts;
        this.pendingBroadcasts = [];
        for (const msg of buffered) {
          this.webview?.postMessage(msg);
        }
        // Provider capabilities: tool taxonomy for webview animation + subagent rendering.
        // Sent once before restoreAgents so characters render with correct animations
        // from the first frame.
        this.webview?.postMessage({
          type: 'providerCapabilities',
          readingTools: [...claudeProvider.readingTools],
          subagentToolNames: [...claudeProvider.subagentToolNames],
        });

        // Settings + folder→Area mappings MUST be dispatched BEFORE restoreAgents
        // and the auto-spawn path. Both paths emit `agentCreated` postMessages via
        // AgentStateStore events; the webview's handler routes each agent through
        // OfficeState.findFreeSeat(folderName), which depends on `areaMappings`.
        // If we restore agents first, Stage-1 (in-Area) is silently skipped for
        // restored / auto-spawned agents and their preferred Area placement is lost.
        const soundEnabled = this.adapter.getSetting<boolean>(GLOBAL_KEY_SOUND_ENABLED, true);
        const lastSeenVersion = this.adapter.getSetting<string>(GLOBAL_KEY_LAST_SEEN_VERSION, '');
        const extensionVersion =
          (this.context.extension.packageJSON as { version?: string }).version ?? '';
        const watchAllSessions = this.adapter.getSetting<boolean>(
          GLOBAL_KEY_WATCH_ALL_SESSIONS,
          false,
        );
        const alwaysShowLabels = this.adapter.getSetting<boolean>(
          GLOBAL_KEY_ALWAYS_SHOW_LABELS,
          false,
        );
        const defaultZoom = this.adapter.getSetting<number>(GLOBAL_KEY_DEFAULT_ZOOM, DEFAULT_ZOOM);
        const ghostHeadlessAgents = this.adapter.getSetting<boolean>(
          GLOBAL_KEY_GHOST_HEADLESS_AGENTS,
          false,
        );
        this.runtime.watchAllSessions.current = watchAllSessions;
        const hooksEnabled = this.adapter.getSetting<boolean>(GLOBAL_KEY_HOOKS_ENABLED, true);
        const hooksInfoShown = this.adapter.getSetting<boolean>(GLOBAL_KEY_HOOKS_INFO_SHOWN, false);
        const showAreas = this.adapter.getSetting<boolean>(GLOBAL_KEY_SHOW_AREAS, false);
        const config = readConfig();
        this.webview?.postMessage({
          type: 'settingsLoaded',
          soundEnabled,
          lastSeenVersion,
          extensionVersion,
          watchAllSessions,
          alwaysShowLabels,
          defaultZoom,
          ghostHeadlessAgents,
          hooksEnabled,
          hooksInfoShown,
          externalAssetDirectories: config.externalAssetDirectories,
          showAreas,
        });

        // Folder→Area mappings (must arrive before any agentCreated/existingAgents
        // so OfficeState.findFreeSeat has the dict when characters are placed).
        this.webview?.postMessage({
          type: 'areaMappingsLoaded',
          mappings: config.vscode.areaMappings ?? {},
        });

        restoreAgents(
          this.adapter,
          this.store.nextAgentId,
          this.store.nextTerminalIndex,
          this.store,
          this.runtime.knownJsonlFiles,
          this.runtime.fileWatchers,
          this.runtime.pollingTimers,
          this.runtime.waitingTimers,
          this.runtime.permissionTimers,
          this.runtime.jsonlPollTimers,
          this.runtime.projectScanTimer,
          this.runtime.activeAgentId,
        );
        // Register all restored agents with hook handler. Archived agents are
        // skipped -- they're invisible until unarchived, and routing hooks to
        // them while hidden would reactivate tool/status state nobody sees.
        for (const agent of this.store.values()) {
          if (agent.archived) continue;
          this.runtime.registerAgent(agent.sessionId, agent.id);
        }

        // Auto-spawn: launch one agent on first webviewReady if the setting is
        // enabled and no agents are currently running.
        if (
          !this.autoSpawnAttempted &&
          vscode.workspace.getConfiguration().get<boolean>(CONFIG_KEY_AUTO_SPAWN_AGENT, false) &&
          this.store.size === 0
        ) {
          this.autoSpawnAttempted = true;
          console.log('[Pixel Agents] Auto-spawning agent on startup');
          // When the user also opted into autoShowPanel, skip terminal.show()
          // so the panel view stays on Pixel Agents. The terminal still runs;
          // clicking the character focuses it via the focusAgent handler.
          const autoShowPanel = vscode.workspace
            .getConfiguration()
            .get<boolean>(CONFIG_KEY_AUTO_SHOW_PANEL, false);
          const prevAgentIds = new Set(this.store.keys());
          await launchNewTerminal(
            this.store.nextAgentId,
            this.store.nextTerminalIndex,
            this.store,
            this.runtime.activeAgentId,
            this.runtime.knownJsonlFiles,
            this.runtime.fileWatchers,
            this.runtime.pollingTimers,
            this.runtime.waitingTimers,
            this.runtime.permissionTimers,
            this.runtime.jsonlPollTimers,
            this.runtime.projectScanTimer,
            () => this.store.persist(),
            undefined,
            undefined,
            autoShowPanel,
          );
          for (const [id, agent] of this.store) {
            if (!prevAgentIds.has(id)) {
              this.runtime.registerAgent(agent.sessionId, id);
            }
          }
        } else {
          // Mark as attempted even when skipping, so subsequent panel focuses
          // (which retrigger webviewReady) never auto-spawn unexpectedly.
          this.autoSpawnAttempted = true;
        }

        // Send workspace folders to webview (only when multi-root)
        const wsFolders = vscode.workspace.workspaceFolders;
        if (wsFolders && wsFolders.length > 1) {
          this.webview?.postMessage({
            type: 'workspaceFolders',
            folders: wsFolders.map((f) => ({ name: f.name, path: f.uri.fsPath })),
          });
        }

        // Ensure project scan runs even with no restored agents (to adopt external
        // terminals) -- one project dir per bundled provider, so isTrackedProjectDir()
        // (which gates hook-driven external-session adoption, including the
        // placeholder reconciliation for CLIs that generate their own session id)
        // recognizes sessions from any of them, not just Claude.
        const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
        console.log(`[Pixel Agents] Debug: Platform: ${process.platform}, arch: ${process.arch}`);
        console.log('[Extension] workspaceRoot:', workspaceRoot);
        const scannedDirs = new Set<string>();
        const scanAllProviderDirs = (cwd?: string): void => {
          // Register the raw workspace path (not a provider storage dir) so
          // isTrackedWorkspacePath() can recognize sessions from providers whose
          // storage directory isn't workspace-scoped (Codex) -- see
          // AgentRuntime.trackWorkspacePath's doc comment.
          this.runtime.trackWorkspacePath(cwd || workspaceRoot || os.homedir());
          for (const provider of bundledProviders.values()) {
            const dir = getProjectDirPath(cwd, provider.id);
            console.log(`[Extension] projectDir (${provider.id}):`, dir);
            if (scannedDirs.has(dir)) continue;
            scannedDirs.add(dir);
            this.runtime.startProjectScan(dir, undefined, provider.id);
          }
        };
        scanAllProviderDirs();

        // In multi-root workspaces, also scan project dirs (per provider) for all
        // other folders so agents running in any workspace folder are discovered
        if (wsFolders && wsFolders.length > 1) {
          for (const folder of wsFolders) {
            scanAllProviderDirs(folder.uri.fsPath);
          }
        }

        // Start external session scanning (detects VS Code extension panel sessions).
        // startExternalScanning's own project-dir arg is vestigial (it scans every
        // dir startProjectScan has registered above); any one call starts the timer.
        const firstScannedDir = scannedDirs.values().next().value;
        if (firstScannedDir) {
          this.runtime.startExternalScanning(firstScannedDir);
        }

        this.runtime.startStaleCheck();

        // Load furniture assets BEFORE sending layout
        (async () => {
          try {
            console.log('[Extension] Loading furniture assets...');
            const extensionPath = this.extensionUri.fsPath;
            console.log('[Extension] extensionPath:', extensionPath);

            // Check bundled location first: extensionPath/dist/assets/
            const bundledAssetsDir = path.join(extensionPath, 'dist', 'assets');
            let assetsRoot: string | null = null;
            if (fs.existsSync(bundledAssetsDir)) {
              console.log('[Extension] Found bundled assets at dist/');
              assetsRoot = path.join(extensionPath, 'dist');
            } else if (workspaceRoot) {
              // Fall back to workspace root (development or external assets)
              console.log('[Extension] Trying workspace for assets...');
              assetsRoot = workspaceRoot;
            }

            if (!assetsRoot) {
              console.log('[Extension] ⚠️  No assets directory found');
              if (this.webview) {
                sendLayout(this.webview, this.defaultLayout);
                // Send agent statuses AFTER layoutLoaded so characters exist when messages arrive
                sendCurrentAgentStatuses(this.store, this.webview);
                this.startLayoutWatcher();
              }
              return;
            }

            console.log('[Extension] Using assetsRoot:', assetsRoot);
            this.assetsRoot = assetsRoot;

            // Load bundled default layout
            this.defaultLayout = loadDefaultLayout(assetsRoot);

            // Load character sprites (bundled + external)
            const charSprites = await this.loadAllCharacterSprites();
            if (charSprites) {
              this.characterPaletteCount = charSprites.characters.length;
            }
            if (charSprites && this.webview) {
              console.log(
                `[Extension] ${charSprites.characters.length} character sprites loaded, sending to webview`,
              );
              sendCharacterSpritesToWebview(this.webview, charSprites);
            }

            // Load pet sprites (bundled + external)
            const petSprites = await this.loadAllPetSprites();
            if (petSprites && this.webview) {
              console.log(
                `[Extension] ${petSprites.pets.length} pet sprites loaded, sending to webview`,
              );
              sendPetSpritesToWebview(this.webview, petSprites);
            }

            // Load floor tiles
            const floorTiles = await loadFloorTiles(assetsRoot);
            if (floorTiles && this.webview) {
              console.log('[Extension] Floor tiles loaded, sending to webview');
              sendFloorTilesToWebview(this.webview, floorTiles);
            }

            // Load wall tiles
            const wallTiles = await loadWallTiles(assetsRoot);
            if (wallTiles && this.webview) {
              console.log('[Extension] Wall tiles loaded, sending to webview');
              sendWallTilesToWebview(this.webview, wallTiles);
            }

            // Load carpet tiles (auto-tile sprite sets, 3 demo variants by default)
            const carpetTiles = await loadCarpetTiles(assetsRoot);
            if (carpetTiles && this.webview) {
              console.log('[Extension] Carpet tiles loaded, sending to webview');
              sendCarpetTilesToWebview(this.webview, carpetTiles);
            }

            const assets = await this.loadAllFurnitureAssets();
            if (assets && this.webview) {
              console.log('[Extension] ✅ Assets loaded, sending to webview');
              sendAssetsToWebview(this.webview, assets);
            }
          } catch (err) {
            console.error('[Extension] ❌ Error loading assets:', err);
          }
          // Always send saved layout (or null for default)
          if (this.webview) {
            console.log('[Extension] Sending saved layout');
            sendLayout(this.webview, this.defaultLayout);
            // Send agent statuses AFTER layoutLoaded so characters exist when messages arrive
            sendCurrentAgentStatuses(this.store, this.webview);
            this.startLayoutWatcher();
          }
        })();
        sendExistingAgents(this.store, this.adapter, this.webview);
      } else if (message.type === 'requestDiagnostics') {
        // Send connection diagnostics for all agents to the Debug View
        this.webview?.postMessage({
          type: 'agentDiagnostics',
          agents: buildAgentDiagnostics(this.store),
        });
      } else if (message.type === 'requestArchivedAgents') {
        this.webview?.postMessage({
          type: 'archivedAgents',
          agents: buildArchivedAgentSummaries(this.store),
        });
      } else if (message.type === 'unarchiveAgent') {
        const agent = this.store.get(message.id as number);
        if (agent?.archived) {
          this.runtime.unarchiveAgent(message.id as number);
        }
      } else if (message.type === 'removeArchivedAgent') {
        // Archived-only guard: permanent delete, never a live agent.
        const agent = this.store.get(message.id as number);
        if (agent?.archived) {
          this.runtime.removeAgent(message.id as number);
        }
      } else if (message.type === 'requestAgentCandidates') {
        this.webview?.postMessage({
          type: 'agentCandidates',
          candidates: agentCandidates.list().map(agentCandidates.toSummary),
        });
      } else if (message.type === 'acceptAgentCandidate') {
        const candidateId = message.candidateId as string;
        if (candidateId) this.runtime.acceptCandidate(candidateId);
      } else if (message.type === 'dismissAgentCandidate') {
        const candidateId = message.candidateId as string;
        if (candidateId) this.runtime.dismissCandidate(candidateId);
      } else if (message.type === 'openSessionsFolder') {
        const projectDir = getProjectDirPath();
        if (projectDir && fs.existsSync(projectDir)) {
          vscode.env.openExternal(vscode.Uri.file(projectDir));
        }
      } else if (message.type === 'openAgentSummary') {
        await this.showMarkdownPreview(
          buildAgentSummaryMarkdown(message.id as number, this.store),
          message.id as number,
          'summary',
        );
      } else if (message.type === 'openAgentTranscript') {
        await this.showMarkdownPreview(
          buildAgentTranscriptMarkdown(message.id as number, this.store),
          message.id as number,
          'history',
        );
      } else if (message.type === 'exportLayout') {
        const layout = readLayoutFromFile();
        if (!layout) {
          vscode.window.showWarningMessage('Pixel Agents: No saved layout to export.');
          return;
        }
        const uri = await vscode.window.showSaveDialog({
          filters: { 'JSON Files': ['json'] },
          defaultUri: vscode.Uri.file(path.join(os.homedir(), 'pixel-agents-layout.json')),
        });
        if (uri) {
          fs.writeFileSync(uri.fsPath, JSON.stringify(layout, null, 2), 'utf-8');
          vscode.window.showInformationMessage('Pixel Agents: Layout exported successfully.');
        }
      } else if (message.type === 'addExternalAssetDirectory') {
        const uris = await vscode.window.showOpenDialog({
          canSelectFolders: true,
          canSelectFiles: false,
          canSelectMany: false,
          openLabel: 'Select Asset Directory',
        });
        if (!uris || uris.length === 0) return;
        const newPath = uris[0].fsPath;
        const cfg = readConfig();
        if (!cfg.externalAssetDirectories.includes(newPath)) {
          cfg.externalAssetDirectories.push(newPath);
          writeConfig(cfg);
        }
        await this.reloadAndSendCharacters();
        await this.reloadAndSendPets();
        await this.reloadAndSendFurniture();
        this.webview?.postMessage({
          type: 'externalAssetDirectoriesUpdated',
          dirs: cfg.externalAssetDirectories,
        });
      } else if (message.type === 'removeExternalAssetDirectory') {
        const cfg = readConfig();
        cfg.externalAssetDirectories = cfg.externalAssetDirectories.filter(
          (d) => d !== (message.path as string),
        );
        writeConfig(cfg);
        await this.reloadAndSendCharacters();
        await this.reloadAndSendPets();
        await this.reloadAndSendFurniture();
        this.webview?.postMessage({
          type: 'externalAssetDirectoriesUpdated',
          dirs: cfg.externalAssetDirectories,
        });
      } else if (message.type === 'importLayout') {
        const uris = await vscode.window.showOpenDialog({
          filters: { 'JSON Files': ['json'] },
          canSelectMany: false,
        });
        if (!uris || uris.length === 0) return;
        try {
          const raw = fs.readFileSync(uris[0].fsPath, 'utf-8');
          const imported = JSON.parse(raw) as Record<string, unknown>;
          if (imported.version !== 1 || !Array.isArray(imported.tiles)) {
            vscode.window.showErrorMessage('Pixel Agents: Invalid layout file.');
            return;
          }
          this.layoutWatcher?.markOwnWrite();
          writeLayoutToFile(imported);
          this.webview?.postMessage({ type: 'layoutLoaded', layout: imported });
          vscode.window.showInformationMessage('Pixel Agents: Layout imported successfully.');
        } catch {
          vscode.window.showErrorMessage('Pixel Agents: Failed to read or parse layout file.');
        }
      }
    });

    vscode.window.onDidChangeActiveTerminal((terminal) => {
      if (!terminal) return;
      this.runtime.activeAgentId.current = null;
      for (const [id, agent] of this.store) {
        if (agent.terminalRef && agent.terminalRef === terminal) {
          this.runtime.activeAgentId.current = id;
          webviewView.webview.postMessage({ type: 'agentSelected', id });
          break;
        }
      }
    });

    vscode.window.onDidCloseTerminal((closed) => {
      for (const [id, agent] of this.store) {
        if (agent.terminalRef && agent.terminalRef === closed) {
          if (this.runtime.activeAgentId.current === id) {
            this.runtime.activeAgentId.current = null;
          }
          // Team cleanup happens regardless of why the terminal closed
          // (decision: teammates keep today's lifecycle either way, whether
          // the lead was archived or its terminal just died).
          if (agent.isTeamLead) {
            this.runtime.removeTeammates(id);
          }
          if (isMainAgent(agent)) {
            // Only a terminal that's still live can match `agent.terminalRef
            // === closed` above -- archiveAgent() clears terminalRef itself,
            // so an agent this handler already archived (via closeAgent)
            // never reaches this branch at all; every main agent that DOES
            // is a terminal that died on its own (closed from the Terminal
            // panel, `exit` typed, the CLI process crashed). Never archive
            // or remove for that -- the character keeps its identity, it
            // just loses its live terminal until resumed or re-launched.
            this.runtime.unregisterAgent(agent.sessionId);
            this.runtime.detachAgent(id);
          } else {
            // Teammate/sub-agent close: unchanged existing behavior.
            this.runtime.dismissalTracker.dismiss(agent.jsonlFile);
            this.runtime.unregisterAgent(agent.sessionId);
            this.runtime.removeAgent(id);
          }
        }
      }
    });
  }

  /** Export current saved layout as a versioned default-layout-{N}.json (dev utility) */
  exportDefaultLayout(): void {
    const layout = readLayoutFromFile();
    if (!layout) {
      vscode.window.showWarningMessage('Pixel Agents: No saved layout found.');
      return;
    }
    const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!workspaceRoot) {
      vscode.window.showErrorMessage('Pixel Agents: No workspace folder found.');
      return;
    }
    const assetsDir = path.join(workspaceRoot, 'webview-ui', 'public', 'assets');

    // Find the next revision number
    let maxRevision = 0;
    if (fs.existsSync(assetsDir)) {
      for (const file of fs.readdirSync(assetsDir)) {
        const match = /^default-layout-(\d+)\.json$/.exec(file);
        if (match) {
          maxRevision = Math.max(maxRevision, parseInt(match[1], 10));
        }
      }
    }
    const nextRevision = maxRevision + 1;
    layout[LAYOUT_REVISION_KEY] = nextRevision;

    const targetPath = path.join(assetsDir, `default-layout-${nextRevision}.json`);
    const json = JSON.stringify(layout, null, 2);
    fs.writeFileSync(targetPath, json, 'utf-8');
    vscode.window.showInformationMessage(
      `Pixel Agents: Default layout exported as revision ${nextRevision} to ${targetPath}`,
    );
  }

  private async loadAllFurnitureAssets(): Promise<LoadedAssets | null> {
    if (!this.assetsRoot) return null;
    return loadAllFurniture(this.assetsRoot, readConfig().externalAssetDirectories);
  }

  private async loadAllCharacterSprites(): Promise<LoadedCharacterSprites | null> {
    if (!this.assetsRoot) return null;
    return loadAllCharacters(this.assetsRoot, readConfig().externalAssetDirectories);
  }

  private async loadAllPetSprites(): Promise<LoadedPetSprites | null> {
    if (!this.assetsRoot) return null;
    return loadAllPets(this.assetsRoot, readConfig().externalAssetDirectories);
  }

  private async reloadAndSendFurniture(): Promise<void> {
    if (!this.assetsRoot || !this.webview) return;
    try {
      const assets = await this.loadAllFurnitureAssets();
      if (assets) {
        sendAssetsToWebview(this.webview, assets);
      }
    } catch (err) {
      console.error('[Extension] Error reloading furniture assets:', err);
    }
  }

  private async reloadAndSendCharacters(): Promise<void> {
    if (!this.assetsRoot || !this.webview) return;
    try {
      const chars = await this.loadAllCharacterSprites();
      if (chars) {
        sendCharacterSpritesToWebview(this.webview, chars);
      }
    } catch (err) {
      console.error('[Extension] Error reloading character sprites:', err);
    }
  }

  private async reloadAndSendPets(): Promise<void> {
    if (!this.assetsRoot || !this.webview) return;
    try {
      const pets = await this.loadAllPetSprites();
      if (pets) {
        sendPetSpritesToWebview(this.webview, pets);
      }
    } catch (err) {
      console.error('[Extension] Error reloading pet sprites:', err);
    }
  }

  private startLayoutWatcher(): void {
    if (this.layoutWatcher) return;
    this.layoutWatcher = watchLayoutFile((layout) => {
      console.log('[Pixel Agents] External layout change — pushing to webview');
      this.webview?.postMessage({ type: 'layoutLoaded', layout });
    });
  }

  /**
   * Apply a fresh external read of vscode-state.json (another VS Code
   * window's write) to this window's local store. Order matters:
   *   1. updateDiskSnapshot() first, unconditionally -- keeps persist()'s
   *      merge base accurate no matter what the loop below does.
   *   2. Leads (and non-team agents) before teammates -- a teammate synced in
   *      before its lead exists locally would show up as a ghost with no
   *      parent, so it's skipped for this tick if its lead isn't there yet
   *      (retried automatically on the next ~2s poll). A background-spawn
   *      child (leadAgentId set, no teamName) is never synced at all -- same
   *      derived-state exclusion restoreAgents already applies; the 1s scan
   *      re-materializes it independently in whichever window owns its lead.
   */
  private applyExternalAgentStateChange(persisted: PersistedAgent[]): void {
    this.store.updateDiskSnapshot(persisted);

    const leads = persisted.filter((p) => p.leadAgentId === undefined);
    const teammates = persisted.filter((p) => p.leadAgentId !== undefined && p.teamName);
    for (const p of [...leads, ...teammates]) {
      if (p.leadAgentId !== undefined && !this.store.has(p.leadAgentId)) continue;
      this.applyExternalAgentRecord(p);
    }
  }

  /** Materialize a single record this window doesn't have yet, or adopt a
   *  newer disk copy's identity/lifecycle fields into one it already does. */
  private applyExternalAgentRecord(p: PersistedAgent): void {
    const existing = this.store.get(p.id);

    if (!existing) {
      // New to this window: another window's agent (or this window just
      // hasn't materialized it yet). Loaded for identity only -- no
      // terminalRef, no JSONL watcher of our own (the owning window already
      // tails it, and starting a second one here would double-process its
      // transcript). No explicit hook-routing registration either: hook
      // events for an unregistered sessionId already auto-discover the
      // matching agent by scanning the store (hookEventHandler.ts) -- the
      // same thing restoreAgents relies on for a boot-time restore.
      const providerId =
        p.providerId ?? inferProviderIdFromTranscriptPath(p.jsonlFile) ?? DEFAULT_PROVIDER_ID;
      const agent: AgentState = {
        id: p.id,
        sessionId: p.sessionId ?? path.basename(p.jsonlFile, '.jsonl'),
        terminalRef: undefined,
        isExternal: p.isExternal ?? false,
        workingDirectory: p.workingDirectory,
        projectDir: p.projectDir,
        jsonlFile: p.jsonlFile,
        fileOffset: 0,
        lineBuffer: '',
        activeToolIds: new Set(),
        activeToolStatuses: new Map(),
        activeToolNames: new Map(),
        activeSubagentToolIds: new Map(),
        activeSubagentToolNames: new Map(),
        backgroundAgentToolIds: new Set(p.backgroundAgentToolIds ?? []),
        isWaiting: false,
        permissionSent: false,
        hadToolsInTurn: false,
        lastDataAt: 0,
        linesProcessed: 0,
        seenUnknownRecordTypes: new Set(),
        folderName: p.folderName,
        label: p.label,
        hookDelivered: false,
        contextTokens: 0,
        maxContextTokens: DEFAULT_MAX_CONTEXT_TOKENS,
        providerId,
        teamName: p.teamName,
        agentName: p.agentName,
        isTeamLead: p.agentName ? undefined : p.isTeamLead,
        leadAgentId: p.leadAgentId,
        teamUsesTmux: p.teamUsesTmux,
        palette: p.palette,
        hueShift: p.hueShift,
        archived: p.archived,
        archivedAt: p.archivedAt,
        updatedAt: p.updatedAt,
      };
      this.store.set(p.id, agent); // fires agentAdded -> agentCreated broadcast
      return;
    }

    // Already tracked locally -- only adopt disk's fields when disk is
    // actually newer. This window may well be the OWNER, whose own local
    // edits are the source of truth; blindly copying disk over an owner's
    // live state would fight its own writes on the very next persist().
    // Never touches activity fields (tools, waiting, context) -- those only
    // ever come from this window's own hooks/JSONL tailing for an agent it
    // owns, never from this sync.
    if ((p.updatedAt ?? 0) <= (existing.updatedAt ?? 0)) return;

    if (existing.label !== p.label) {
      existing.label = p.label;
      this.store.broadcast({ type: 'agentLabel', id: p.id, label: existing.label ?? '' });
    }
    if (existing.providerId !== p.providerId) {
      existing.providerId = p.providerId;
      this.store.broadcast({ type: 'agentProvider', id: p.id, providerId: existing.providerId });
    }
    // palette/hueShift/folderName have no dedicated live-update broadcast --
    // applied to AgentState so the NEXT agentCreated/restore reflects them
    // correctly, but an already-rendered character in this window won't
    // instantly recolor. Accepted, narrow: cosmetic-only, self-corrects on
    // this agent's next agentCreated (e.g. after a reload).
    existing.palette = p.palette;
    existing.hueShift = p.hueShift;
    existing.folderName = p.folderName;
    existing.updatedAt = p.updatedAt;

    const wasArchived = !!existing.archived;
    const nowArchived = !!p.archived;
    if (wasArchived !== nowArchived) {
      if (nowArchived && existing.terminalRef) {
        // This window owns the live terminal for an agent another window
        // just archived -- close it locally too, same cleanup closeAgent()
        // already does when the user archives from THIS window directly.
        const dying = existing.terminalRef;
        existing.terminalRef = undefined;
        dying.dispose();
      }
      // dirty=false: adopting an external decision, not making a new local
      // one -- see AgentStateStore.setArchived's doc comment.
      this.store.setArchived(p.id, nowArchived, false);
    }
  }

  dispose() {
    this.pixelAgentsServer?.stop();
    this.pixelAgentsServer = null;
    this.runtime.dispose();
    this.layoutWatcher?.dispose();
    this.layoutWatcher = null;
    this.agentStateWatcher?.dispose();
    this.agentStateWatcher = null;
    this.store.dispose();
  }
}

function getWebviewContent(webview: vscode.Webview, extensionUri: vscode.Uri): string {
  const distPath = vscode.Uri.joinPath(extensionUri, 'dist', 'webview');
  const indexPath = vscode.Uri.joinPath(distPath, 'index.html').fsPath;

  let html = fs.readFileSync(indexPath, 'utf-8');

  html = html.replace(/(href|src)="\.\/([^"]+)"/g, (_match, attr, filePath) => {
    const fileUri = vscode.Uri.joinPath(distPath, filePath);
    const webviewUri = webview.asWebviewUri(fileUri);
    return `${attr}="${webviewUri}"`;
  });

  return html;
}
