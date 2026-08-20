import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { AgentStateStore } from '../src/agentStateStore.js';
import {
  buildAgentSummaryMarkdown,
  buildAgentTranscriptMarkdown,
  findRecentExchange,
} from '../src/agentSummary.js';
import type { AgentState } from '../src/types.js';

function createTestAgent(jsonlFile: string): AgentState {
  return {
    id: 1,
    sessionId: 'codex-session',
    isExternal: true,
    projectDir: '/workspace/project',
    jsonlFile,
    fileOffset: 0,
    lineBuffer: '',
    activeToolIds: new Set(),
    activeToolStatuses: new Map(),
    activeToolNames: new Map(),
    activeSubagentToolIds: new Map(),
    activeSubagentToolNames: new Map(),
    backgroundAgentToolIds: new Set(),
    isWaiting: false,
    permissionSent: false,
    hadToolsInTurn: false,
    lastDataAt: 0,
    linesProcessed: 0,
    seenUnknownRecordTypes: new Set(),
    hookDelivered: false,
    contextTokens: 0,
    maxContextTokens: 1_000_000,
    providerId: 'codex',
  };
}

describe('agent summaries', () => {
  let tmpDir: string;
  let transcriptPath: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pxl-summary-'));
    transcriptPath = path.join(tmpDir, 'rollout.jsonl');
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('reads the latest prompt and response from a Codex rollout transcript', () => {
    fs.writeFileSync(
      transcriptPath,
      [
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'Fix persistence' }],
          },
        }),
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'Persistence is fixed.' }],
          },
        }),
      ].join('\n'),
    );

    expect(findRecentExchange(transcriptPath)).toEqual({
      lastUserText: 'Fix persistence',
      lastAssistantText: 'Persistence is fixed.',
    });

    const store = new AgentStateStore();
    store.set(1, {
      ...createTestAgent(transcriptPath),
      projectDir: '/Users/renato/.codex/sessions/2026/08/19',
      workingDirectory: '/workspace/active-project',
    });
    const markdown = buildAgentSummaryMarkdown(1, store);

    expect(markdown).toContain('**Provider:** codex');
    expect(markdown).toContain('**Folder:** active-project');
    expect(markdown).toContain('**Path:** `/workspace/active-project`');
    expect(markdown).toContain('**Transcript storage:** `/Users/renato/.codex/sessions/2026/08/19`');
    expect(markdown).toContain('**Last prompt:**');
    expect(markdown).toContain('Fix persistence');
    expect(markdown).toContain('Persistence is fixed.');
  });

  it('renders Codex rollout messages in the complete conversation tab', () => {
    fs.writeFileSync(
      transcriptPath,
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Hello from Codex' }],
        },
      }),
    );

    const store = new AgentStateStore();
    store.set(1, createTestAgent(transcriptPath));

    expect(buildAgentTranscriptMarkdown(1, store)).toContain('Hello from Codex');
  });

  it('reads Cursor transcripts, whose role is a top-level field', () => {
    fs.writeFileSync(
      transcriptPath,
      [
        JSON.stringify({
          role: 'user',
          message: { content: [{ type: 'text', text: 'Review this' }] },
        }),
        JSON.stringify({
          role: 'assistant',
          message: { content: [{ type: 'text', text: 'Review complete' }] },
        }),
      ].join('\n'),
    );

    expect(findRecentExchange(transcriptPath)).toEqual({
      lastUserText: 'Review this',
      lastAssistantText: 'Review complete',
    });
  });

  it('strips Cursor prompt-wrapper tags (<timestamp>, <user_query>) down to what the user typed', () => {
    // Exact shape captured from a real ~/.cursor/projects/**/agent-transcripts
    // rollout: every user turn is wrapped in a <timestamp> tag, and real
    // user-typed text lives inside a sibling <user_query> tag.
    fs.writeFileSync(
      transcriptPath,
      [
        JSON.stringify({
          role: 'user',
          message: {
            content: [
              {
                type: 'text',
                text: '<timestamp>Thursday, Aug 20, 2026, 10:55 AM (UTC-3)</timestamp>\n<user_query>\nolaaa\n</user_query>',
              },
            ],
          },
        }),
        JSON.stringify({
          role: 'assistant',
          message: {
            content: [{ type: 'text', text: 'Olá! Em que posso ajudar no pixel-agents hoje?' }],
          },
        }),
      ].join('\n'),
    );

    expect(findRecentExchange(transcriptPath)).toEqual({
      lastUserText: 'olaaa',
      lastAssistantText: 'Olá! Em que posso ajudar no pixel-agents hoje?',
    });
  });

  it('collapses a Cursor <image_files> attachment listing to a short marker', () => {
    fs.writeFileSync(
      transcriptPath,
      JSON.stringify({
        role: 'user',
        message: {
          content: [
            {
              type: 'text',
              text:
                '[Image]\n<image_files>\nThe following images were provided by the user and saved to the workspace for future use:\n' +
                '1. /Users/renato/.cursor/projects/x/assets/screenshot.png\n</image_files>\n' +
                '<timestamp>Saturday, Jul 4, 2026, 6:07 PM (UTC-3)</timestamp>',
            },
          ],
        },
      }),
    );

    expect(findRecentExchange(transcriptPath).lastUserText).toBe('[image attached]');
  });

  it('skips a Cursor record that is pure injected <mcp_meta_tools> documentation (no <user_query>)', () => {
    // Cursor occasionally injects MCP tool docs as its own "user"-role turn
    // with no <user_query> tag at all -- nothing a human wrote. It must not
    // shadow the real, earlier prompt the person actually typed.
    fs.writeFileSync(
      transcriptPath,
      [
        JSON.stringify({
          role: 'user',
          message: {
            content: [
              {
                type: 'text',
                text: '<timestamp>Wednesday, Jul 15, 2026, 8:47 PM (UTC-3)</timestamp>\n<user_query>\nreal question here\n</user_query>',
              },
            ],
          },
        }),
        JSON.stringify({
          role: 'user',
          message: {
            content: [{ type: 'text', text: '<mcp_meta_tools>\nYou have access to MCP tools...\n</mcp_meta_tools>' }],
          },
        }),
      ].join('\n'),
    );

    expect(findRecentExchange(transcriptPath).lastUserText).toBe('real question here');
  });
});
