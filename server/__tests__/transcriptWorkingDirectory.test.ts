import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  readTranscriptSessionId,
  readTranscriptWorkingDirectory,
} from '../src/transcriptWorkingDirectory.js';

describe('transcriptWorkingDirectory helpers', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pxl-transcript-meta-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('reads cwd and session_id from transcript metadata', () => {
    const jsonl = path.join(tmpDir, 'session.jsonl');
    fs.writeFileSync(
      jsonl,
      [
        JSON.stringify({
          type: 'session_meta',
          session_id: 'sess-meta-1',
          payload: { cwd: '/workspace/meta-project' },
        }),
      ].join('\n'),
    );

    expect(readTranscriptWorkingDirectory(jsonl)).toBe('/workspace/meta-project');
    expect(readTranscriptSessionId(jsonl, 'claude')).toBe('sess-meta-1');
  });

  it('falls back to the Codex rollout filename suffix when metadata has no session id', () => {
    const jsonl = path.join(
      tmpDir,
      'rollout-2026-08-20T19-48-26-01a01c36-28d8-7ad3-93a6-94478642ccbd.jsonl',
    );
    fs.writeFileSync(
      jsonl,
      [JSON.stringify({ type: 'session_meta', payload: { cwd: '/workspace/codex-project' } })].join(
        '\n',
      ),
    );

    expect(readTranscriptWorkingDirectory(jsonl)).toBe('/workspace/codex-project');
    expect(readTranscriptSessionId(jsonl, 'codex')).toBe(
      '01a01c36-28d8-7ad3-93a6-94478642ccbd',
    );
  });

  it('does not guess a non-Codex session id from the filename alone', () => {
    const jsonl = path.join(tmpDir, 'opaque-name.jsonl');
    fs.writeFileSync(jsonl, '');

    expect(readTranscriptSessionId(jsonl, 'claude')).toBeUndefined();
  });
});
