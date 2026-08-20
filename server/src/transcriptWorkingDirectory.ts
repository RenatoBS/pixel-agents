import * as fs from 'node:fs';
import * as path from 'node:path';

/** Session metadata is written at the start of every supported JSONL format. */
const METADATA_SCAN_BYTES = 64 * 1024;
const CODEX_ROLLOUT_FILENAME_RE = /^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-(.+)$/;

type TranscriptRecord = {
  cwd?: unknown;
  session_id?: unknown;
  sessionId?: unknown;
  workspace_roots?: unknown;
  payload?: {
    cwd?: unknown;
    session_id?: unknown;
    sessionId?: unknown;
  };
};

function readTranscriptMetadata(jsonlFile: string): { cwd?: string; sessionId?: string } {
  let text: string;
  try {
    const stat = fs.statSync(jsonlFile);
    const length = Math.min(stat.size, METADATA_SCAN_BYTES);
    if (length <= 0) return {};
    const fd = fs.openSync(jsonlFile, 'r');
    try {
      const buffer = Buffer.alloc(length);
      fs.readSync(fd, buffer, 0, length, 0);
      text = buffer.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return {};
  }

  let cwd: string | undefined;
  let sessionId: string | undefined;

  for (const line of text.split('\n')) {
    if (!line) continue;
    let record: TranscriptRecord;
    try {
      record = JSON.parse(line) as TranscriptRecord;
    } catch {
      continue;
    }
    if (!cwd) {
      if (typeof record.cwd === 'string' && record.cwd) cwd = record.cwd;
      else if (typeof record.payload?.cwd === 'string' && record.payload.cwd) cwd = record.payload.cwd;
      else if (
        Array.isArray(record.workspace_roots) &&
        typeof record.workspace_roots[0] === 'string'
      ) {
        cwd = record.workspace_roots[0];
      }
    }
    if (!sessionId) {
      if (typeof record.session_id === 'string' && record.session_id) sessionId = record.session_id;
      else if (typeof record.sessionId === 'string' && record.sessionId)
        sessionId = record.sessionId;
      else if (typeof record.payload?.session_id === 'string' && record.payload.session_id)
        sessionId = record.payload.session_id;
      else if (typeof record.payload?.sessionId === 'string' && record.payload.sessionId)
        sessionId = record.payload.sessionId;
    }
    if (cwd && sessionId) return { cwd, sessionId };
  }

  return { cwd, sessionId };
}

/**
 * Read the working directory recorded in a transcript's startup metadata.
 *
 * Storage paths are not workspace paths: Codex groups transcripts by date and
 * Cursor/Claude place them below provider-owned directories. This is intentionally
 * format-tolerant so the runtime can use a real cwd when one is present without
 * making the shared scanner depend on a provider's storage layout.
 */
export function readTranscriptWorkingDirectory(jsonlFile: string): string | undefined {
  return readTranscriptMetadata(jsonlFile).cwd;
}

/**
 * Read the canonical session ID recorded in a transcript's startup metadata.
 *
 * Codex rollout filenames are not themselves resumable session IDs: the file is
 * named `rollout-<timestamp>-<sessionId>.jsonl`. When metadata doesn't expose a
 * session id, fall back to stripping that fixed rollout prefix for Codex files.
 */
export function readTranscriptSessionId(
  jsonlFile: string,
  providerId?: string,
): string | undefined {
  const sessionId = readTranscriptMetadata(jsonlFile).sessionId;
  if (sessionId) return sessionId;
  if (providerId === 'codex') {
    const match = CODEX_ROLLOUT_FILENAME_RE.exec(path.basename(jsonlFile, '.jsonl'));
    if (match?.[1]) return match[1];
  }
  return undefined;
}
