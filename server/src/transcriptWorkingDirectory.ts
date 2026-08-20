import * as fs from 'node:fs';

/** Session metadata is written at the start of every supported JSONL format. */
const METADATA_SCAN_BYTES = 64 * 1024;

type TranscriptRecord = {
  cwd?: unknown;
  workspace_roots?: unknown;
  payload?: { cwd?: unknown };
};

/**
 * Read the working directory recorded in a transcript's startup metadata.
 *
 * Storage paths are not workspace paths: Codex groups transcripts by date and
 * Cursor/Claude place them below provider-owned directories. This is intentionally
 * format-tolerant so the runtime can use a real cwd when one is present without
 * making the shared scanner depend on a provider's storage layout.
 */
export function readTranscriptWorkingDirectory(jsonlFile: string): string | undefined {
  let text: string;
  try {
    const stat = fs.statSync(jsonlFile);
    const length = Math.min(stat.size, METADATA_SCAN_BYTES);
    if (length <= 0) return undefined;
    const fd = fs.openSync(jsonlFile, 'r');
    try {
      const buffer = Buffer.alloc(length);
      fs.readSync(fd, buffer, 0, length, 0);
      text = buffer.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return undefined;
  }

  for (const line of text.split('\n')) {
    if (!line) continue;
    let record: TranscriptRecord;
    try {
      record = JSON.parse(line) as TranscriptRecord;
    } catch {
      continue;
    }
    if (typeof record.cwd === 'string' && record.cwd) return record.cwd;
    if (typeof record.payload?.cwd === 'string' && record.payload.cwd) return record.payload.cwd;
    if (Array.isArray(record.workspace_roots) && typeof record.workspace_roots[0] === 'string') {
      return record.workspace_roots[0];
    }
  }
  return undefined;
}
