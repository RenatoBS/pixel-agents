import * as fs from 'node:fs';
import * as path from 'node:path';

import type { AgentStateStore } from './agentStateStore.js';
import { CONTEXT_SEED_TAIL_BYTES } from './constants.js';

/** How much of a text block to keep in the summary before truncating. */
const TEXT_PREVIEW_MAX_CHARS = 1000;

interface ContentBlock {
  type?: string;
  text?: string;
}

interface TranscriptRecord {
  type?: string;
  role?: string;
  message?: { content?: unknown };
  content?: unknown;
  payload?: {
    type?: string;
    role?: string;
    content?: unknown;
  };
}

interface TranscriptMessage {
  role: 'user' | 'assistant';
  content: unknown;
}

/**
 * Cursor wraps the text it writes to its transcript in structural tags that
 * are never meant for a human reader: a `<timestamp>` tag on every user turn,
 * a `<user_query>` tag around the text a person actually typed, an
 * `<image_files>` block listing local attachment paths, and -- when Cursor
 * injects MCP tool documentation as its own "user"-role turn -- a whole
 * record that's nothing but `<mcp_meta_tools>` boilerplate with no
 * `<user_query>` at all. Strips all of that down to what a person actually
 * wrote, or returns null when nothing did (pure injected context). Claude and
 * Codex text never contains these tags, so this is a no-op for them.
 */
function cleanCursorPromptText(text: string): string | null {
  const trimmed = text.trim();
  if (trimmed.length === 0) return null;

  // Genuine user-typed text lives inside <user_query>...</user_query>; prefer
  // it over the raw blob (also drops the sibling <timestamp> tag for free).
  const queryMatch = trimmed.match(/<user_query>([\s\S]*?)<\/user_query>/);
  if (queryMatch) {
    const inner = queryMatch[1].trim();
    return inner.length > 0 ? inner : null;
  }
  // No <user_query> tag anywhere: an mcp_meta_tools-only record is injected
  // tool documentation, not something the user wrote -- nothing to show.
  if (/^<mcp_meta_tools>/.test(trimmed)) return null;

  const cleaned = trimmed
    .replace(/<timestamp>[\s\S]*?<\/timestamp>/g, '')
    .replace(/\[Image\]\s*<image_files>[\s\S]*?<\/image_files>/g, '[image attached]')
    .trim();
  return cleaned.length > 0 ? cleaned : null;
}

/**
 * Plain-text a user/assistant record's `content` reduces to, or null when it
 * carries nothing worth showing (tool_use/tool_result-only turns, or --
 * Cursor only -- pure injected context with no text a human actually typed).
 *
 * Mirrors the CLAUDE.md note that `content` can be a string (real prompt/reply)
 * or an array of blocks (tool calls, tool results, or text chunks). Claude
 * calls prose blocks `text`; Codex uses `input_text` and `output_text`.
 */
function extractPlainText(content: unknown): string | null {
  if (typeof content === 'string') {
    return cleanCursorPromptText(content);
  }
  if (Array.isArray(content)) {
    const text = (content as ContentBlock[])
      .filter(
        (b) =>
          (b?.type === 'text' || b?.type === 'input_text' || b?.type === 'output_text') &&
          typeof b.text === 'string',
      )
      .map((b) => b.text as string)
      .join('\n')
      .trim();
    return text.length > 0 ? cleanCursorPromptText(text) : null;
  }
  return null;
}

/**
 * Extract a conversational message from either Claude/Cursor's flat transcript
 * records or Codex's rollout envelopes. Tool-only and developer records are
 * deliberately ignored: a Summary should show the last human/agent exchange,
 * not implementation chatter or tool payloads.
 */
function extractTranscriptMessage(record: TranscriptRecord): TranscriptMessage | null {
  if (record.type === 'user' || record.type === 'assistant') {
    return {
      role: record.type,
      content: record.message?.content ?? record.content,
    };
  }

  // Cursor's transcript records put the role at the top level instead of in
  // `type`, while retaining the same message.content blocks as Claude.
  if (record.role === 'user' || record.role === 'assistant') {
    return { role: record.role, content: record.message?.content ?? record.content };
  }

  if (
    (record.type === 'response_item' || record.type === 'event_msg') &&
    record.payload?.type === 'message' &&
    (record.payload.role === 'user' || record.payload.role === 'assistant')
  ) {
    return { role: record.payload.role, content: record.payload.content };
  }

  return null;
}

function truncate(text: string): string {
  if (text.length <= TEXT_PREVIEW_MAX_CHARS) return text;
  return `${text.slice(0, TEXT_PREVIEW_MAX_CHARS)}…`;
}

/** Most recent real user prompt and assistant reply found in a transcript's tail. */
export interface RecentExchange {
  lastUserText?: string;
  lastAssistantText?: string;
}

/**
 * Read the last chunk of a transcript file and pull out the newest user prompt
 * and newest assistant reply, scanning backward so a long tool-heavy turn
 * doesn't need to be replayed from the start. Best-effort: any read/parse
 * failure yields an empty result rather than throwing (transcripts are
 * append-only and can be mid-write).
 */
export function findRecentExchange(jsonlFile: string): RecentExchange {
  const result: RecentExchange = {};
  let text: string;
  try {
    const stat = fs.statSync(jsonlFile);
    const start = Math.max(0, stat.size - CONTEXT_SEED_TAIL_BYTES);
    const length = stat.size - start;
    if (length <= 0) return result;
    const fd = fs.openSync(jsonlFile, 'r');
    try {
      const buf = Buffer.alloc(length);
      fs.readSync(fd, buf, 0, length, start);
      text = buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
    // A mid-file start lands inside a record; drop that fragment.
    if (start > 0) text = text.slice(text.indexOf('\n') + 1);
  } catch {
    return result;
  }

  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (result.lastUserText && result.lastAssistantText) break;
    const line = lines[i];
    if (!line) continue;
    let record: TranscriptRecord;
    try {
      record = JSON.parse(line) as TranscriptRecord;
    } catch {
      continue;
    }
    const message = extractTranscriptMessage(record);
    if (message?.role === 'user' && !result.lastUserText) {
      const plain = extractPlainText(message.content);
      if (plain) result.lastUserText = truncate(plain);
    } else if (message?.role === 'assistant' && !result.lastAssistantText) {
      const plain = extractPlainText(message.content);
      if (plain) result.lastAssistantText = truncate(plain);
    }
  }
  return result;
}

/**
 * Build a read-only, human-readable summary of one agent -- folder, session,
 * provider, current activity, and (best-effort) the most recent exchange --
 * for the "Summary" context-menu action. Shared by the VS Code adapter (opens
 * it as a new editor tab); standalone has no surface for it yet.
 */
export function buildAgentSummaryMarkdown(agentId: number, store: AgentStateStore): string | null {
  const agent = store.get(agentId);
  if (!agent) return null;

  const title = agent.label || agent.agentName || `Agent ${agentId}`;
  const lines: string[] = [`# ${title}`, ''];

  lines.push('## Overview', '');
  const workingDirectory = agent.workingDirectory ?? agent.projectDir;
  lines.push(`- **Folder:** ${agent.folderName ?? path.basename(workingDirectory)}`);
  lines.push(`- **Path:** \`${workingDirectory}\``);
  if (agent.workingDirectory && agent.workingDirectory !== agent.projectDir) {
    lines.push(`- **Transcript storage:** \`${agent.projectDir}\``);
  }
  lines.push(`- **Provider:** ${agent.providerId ?? 'claude'}`);
  if (agent.sessionId) lines.push(`- **Session ID:** \`${agent.sessionId}\``);
  if (agent.teamName) {
    const role = agent.isTeamLead ? 'Lead' : (agent.agentName ?? 'Teammate');
    lines.push(`- **Team:** ${agent.teamName} (${role})`);
  }

  const activeTools = [...agent.activeToolNames.values()];
  const status = agent.isWaiting
    ? 'Waiting for input'
    : activeTools.length > 0
      ? `Active — ${activeTools.join(', ')}`
      : 'Active';
  lines.push(`- **Status:** ${status}`);

  if (agent.contextTokens > 0) {
    const pct = Math.round((agent.contextTokens / agent.maxContextTokens) * 100);
    lines.push(
      `- **Context usage:** ${agent.contextTokens.toLocaleString()} / ${agent.maxContextTokens.toLocaleString()} tokens (${pct}%)`,
    );
  }

  const { lastUserText, lastAssistantText } = agent.jsonlFile
    ? findRecentExchange(agent.jsonlFile)
    : {};

  if (lastUserText || lastAssistantText) {
    lines.push('', '## Recent activity', '');
    if (lastUserText) {
      lines.push('**Last prompt:**', '', lastUserText, '');
    }
    if (lastAssistantText) {
      lines.push('**Last response:**', '', lastAssistantText, '');
    }
  }

  return lines.join('\n');
}

/**
 * Build a read-only, human-readable rendering of an agent's ENTIRE
 * conversation -- every user prompt and assistant reply, in order -- for the
 * "Open conversation (tab)" context-menu action. Unlike `buildAgentSummaryMarkdown`
 * (folder/session overview + only the most recent exchange), this walks the
 * whole transcript forward and skips tool-use/tool-result-only turns. Best
 * effort: a malformed line is silently skipped rather than aborting the read.
 * Shared by the VS Code adapter (opens it as a new editor tab); standalone
 * has no surface for it yet.
 */
export function buildAgentTranscriptMarkdown(
  agentId: number,
  store: AgentStateStore,
): string | null {
  const agent = store.get(agentId);
  if (!agent) return null;

  const title = agent.label || agent.agentName || `Agent ${agentId}`;
  const lines: string[] = [`# ${title}`, ''];

  if (!agent.jsonlFile || !fs.existsSync(agent.jsonlFile)) {
    lines.push('_No conversation transcript found yet._');
    return lines.join('\n');
  }

  let text: string;
  try {
    text = fs.readFileSync(agent.jsonlFile, 'utf8');
  } catch {
    lines.push('_Conversation transcript could not be read._');
    return lines.join('\n');
  }

  let turnCount = 0;
  for (const line of text.split('\n')) {
    if (!line) continue;
    let record: TranscriptRecord;
    try {
      record = JSON.parse(line) as TranscriptRecord;
    } catch {
      continue;
    }
    const message = extractTranscriptMessage(record);
    if (!message) continue;
    const plain = extractPlainText(message.content);
    if (!plain) continue;
    const heading = message.role === 'user' ? 'User' : 'Assistant';
    lines.push(`## ${heading}`, '', plain, '');
    turnCount++;
  }

  if (turnCount === 0) {
    lines.push('_No conversation text found (tool-only transcript so far)._');
  }

  return lines.join('\n');
}
