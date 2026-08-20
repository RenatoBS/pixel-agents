import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';

import { codexProvider } from '../src/providers/hook/codex/codex.js';

describe('codexProvider', () => {
  describe('identity', () => {
    it('has kind "hook"', () => {
      expect(codexProvider.kind).toBe('hook');
    });
    it('has id "codex"', () => {
      expect(codexProvider.id).toBe('codex');
    });
    it('has a displayName', () => {
      expect(codexProvider.displayName).toBe('Codex');
    });
    it('has protocolVersion 1', () => {
      expect(codexProvider.protocolVersion).toBe(1);
    });
    it('has no sub-agent tools (none observed in real rollout files)', () => {
      expect(codexProvider.subagentToolNames.size).toBe(0);
      expect(codexProvider.permissionExemptTools.size).toBe(0);
    });
    it('has no reading-tools split (exec_command covers both reads and writes)', () => {
      expect(codexProvider.readingTools.size).toBe(0);
    });
    it('has a terminalNamePrefix', () => {
      expect(codexProvider.terminalNamePrefix).toBe('Codex');
    });
    it('does not use a caller-assigned session id', () => {
      expect(codexProvider.usesCallerAssignedSessionId).toBeFalsy();
    });
    it('has no linked TeamProvider (Agent Teams is Claude-only)', () => {
      expect(codexProvider.team).toBeUndefined();
    });
    it('returns date-partitioned session dirs', () => {
      const dirs = codexProvider.getSessionDirs?.('/some/workspace');
      expect(dirs?.length).toBe(2);
      expect(dirs?.[0]).toMatch(/\.codex[/\\]sessions[/\\]\d{4}[/\\]\d{2}[/\\]\d{2}$/);
    });
    it('returns the sessions root for getAllSessionRoots', () => {
      const roots = codexProvider.getAllSessionRoots?.();
      expect(roots?.length).toBe(1);
      expect(roots?.[0]).toMatch(/\.codex[/\\]sessions$/);
    });
  });

  describe('buildLaunchCommand', () => {
    it('launches plain codex with no args by default', () => {
      const launch = codexProvider.buildLaunchCommand?.('unused', '/cwd');
      expect(launch?.command).toBe('codex');
      expect(launch?.args).toEqual([]);
    });
    it('adds the bypass flag when requested', () => {
      const launch = codexProvider.buildLaunchCommand?.('unused', '/cwd', {
        bypassPermissions: true,
      });
      expect(launch?.args).toEqual(['--dangerously-bypass-approvals-and-sandbox']);
    });
  });

  describe('buildResumeCommand', () => {
    it('opens the requested Codex session', () => {
      const resume = codexProvider.buildResumeCommand?.('session-123', '/cwd');
      expect(resume).toEqual({
        command: 'codex',
        args: ['resume', 'session-123'],
        env: { PWD: '/cwd' },
      });
    });
  });

  describe('normalizeHookEvent', () => {
    it('returns null when hook_event_name is missing', () => {
      expect(codexProvider.normalizeHookEvent({ session_id: 'x' })).toBeNull();
    });
    it('returns null when session_id is missing', () => {
      expect(codexProvider.normalizeHookEvent({ hook_event_name: 'Stop' })).toBeNull();
    });
    it('returns null for unknown hook event names', () => {
      expect(
        codexProvider.normalizeHookEvent({ hook_event_name: 'SomethingWeird', session_id: 'x' }),
      ).toBeNull();
    });
    it('returns null for Notification (Codex has no such event)', () => {
      expect(
        codexProvider.normalizeHookEvent({ hook_event_name: 'Notification', session_id: 'x' }),
      ).toBeNull();
    });
    it('returns null for UserPromptSubmit (no normalized kind exists for it)', () => {
      expect(
        codexProvider.normalizeHookEvent({ hook_event_name: 'UserPromptSubmit', session_id: 'x' }),
      ).toBeNull();
    });

    it('normalizes PreToolUse with tool_name + tool_input', () => {
      const result = codexProvider.normalizeHookEvent({
        hook_event_name: 'PreToolUse',
        session_id: 'sess-1',
        tool_name: 'exec_command',
        tool_input: { cmd: 'git status' },
      });
      expect(result?.sessionId).toBe('sess-1');
      expect(result?.event.kind).toBe('toolStart');
      if (result?.event.kind === 'toolStart') {
        expect(result.event.toolName).toBe('exec_command');
        expect(result.event.toolId.startsWith('hook-')).toBe(true);
        expect(result.event.input).toEqual({ cmd: 'git status' });
      }
    });

    it('normalizes PostToolUse to toolEnd with sentinel toolId', () => {
      const result = codexProvider.normalizeHookEvent({
        hook_event_name: 'PostToolUse',
        session_id: 'sess-1',
      });
      expect(result?.event.kind).toBe('toolEnd');
    });

    it('normalizes Stop to turnEnd', () => {
      const result = codexProvider.normalizeHookEvent({
        hook_event_name: 'Stop',
        session_id: 'sess-1',
      });
      expect(result?.event.kind).toBe('turnEnd');
    });

    it('normalizes SubagentStart with agent_type as toolName', () => {
      const result = codexProvider.normalizeHookEvent({
        hook_event_name: 'SubagentStart',
        session_id: 'sess-1',
        agent_type: 'reviewer',
      });
      expect(result?.event.kind).toBe('subagentStart');
      if (result?.event.kind === 'subagentStart') {
        expect(result.event.toolName).toBe('reviewer');
        expect(result.event.toolId.startsWith('hook-sub-reviewer-')).toBe(true);
      }
    });

    it('normalizes SubagentStop to subagentEnd', () => {
      const result = codexProvider.normalizeHookEvent({
        hook_event_name: 'SubagentStop',
        session_id: 'sess-1',
      });
      expect(result?.event.kind).toBe('subagentEnd');
    });

    it('normalizes PermissionRequest to permissionRequest', () => {
      const result = codexProvider.normalizeHookEvent({
        hook_event_name: 'PermissionRequest',
        session_id: 'sess-1',
      });
      expect(result?.event.kind).toBe('permissionRequest');
    });

    it('normalizes SessionStart with source/transcript_path/cwd', () => {
      const result = codexProvider.normalizeHookEvent({
        hook_event_name: 'SessionStart',
        session_id: 'sess-1',
        source: 'startup',
        transcript_path: '/home/u/.codex/sessions/2026/08/13/rollout-x-sess-1.jsonl',
        cwd: '/home/u/project',
      });
      expect(result?.event.kind).toBe('sessionStart');
      if (result?.event.kind === 'sessionStart') {
        expect(result.event.source).toBe('startup');
        expect(result.event.transcriptPath).toBe(
          '/home/u/.codex/sessions/2026/08/13/rollout-x-sess-1.jsonl',
        );
        expect(result.event.cwd).toBe('/home/u/project');
      }
    });

    it('normalizes SessionEnd with reason', () => {
      const result = codexProvider.normalizeHookEvent({
        hook_event_name: 'SessionEnd',
        session_id: 'sess-1',
        reason: 'other',
      });
      expect(result?.event.kind).toBe('sessionEnd');
      if (result?.event.kind === 'sessionEnd') {
        expect(result.event.reason).toBe('other');
      }
    });
  });

  describe('formatToolStatus', () => {
    it('formats exec_command using the cmd field (real rollout shape)', () => {
      expect(codexProvider.formatToolStatus('exec_command', { cmd: 'git status --short' })).toBe(
        'Running: git status --short',
      );
    });
    it('formats exec_command defensively via the command field too', () => {
      expect(codexProvider.formatToolStatus('exec_command', { command: 'ls -la' })).toBe(
        'Running: ls -la',
      );
    });
    it('formats apply_patch by extracting the file path from patch text', () => {
      const patch = '*** Begin Patch\n*** Update File: src/foo.ts\n@@\n-old\n+new\n*** End Patch';
      expect(codexProvider.formatToolStatus('apply_patch', patch)).toBe('Editing foo.ts');
    });
    it('falls back to a generic message when apply_patch has no parseable file', () => {
      expect(codexProvider.formatToolStatus('apply_patch', 'not a patch')).toBe('Editing files');
    });
    it('formats update_plan', () => {
      expect(codexProvider.formatToolStatus('update_plan', { plan: [] })).toBe('Updating plan');
    });
    it('formats write_stdin', () => {
      expect(codexProvider.formatToolStatus('write_stdin', {})).toBe('Sending input');
    });
    it('falls back to "Using X" for unknown tools', () => {
      expect(codexProvider.formatToolStatus('FancyTool', {})).toBe('Using FancyTool');
    });
    it('handles undefined input', () => {
      expect(codexProvider.formatToolStatus('exec_command', undefined)).toBe('Running: ');
    });
  });

  describe('resolveTranscriptPath', () => {
    it('returns undefined when no matching file exists on disk', () => {
      expect(
        codexProvider.resolveTranscriptPath?.('nonexistent-session-id', '/cwd'),
      ).toBeUndefined();
    });
  });

  describe('isAdoptableGlobalSession', () => {
    const tmpFiles: string[] = [];

    afterEach(() => {
      for (const f of tmpFiles.splice(0)) {
        try {
          fs.unlinkSync(f);
        } catch {
          /* already gone */
        }
      }
    });

    function writeTmpFile(content: string): string {
      const file = path.join(os.tmpdir(), `codex-test-${Date.now()}-${Math.random()}.jsonl`);
      fs.writeFileSync(file, content, 'utf-8');
      tmpFiles.push(file);
      return file;
    }

    it('is false for a Codex Desktop bulk-imported transcript', () => {
      const file = writeTmpFile(
        [
          '{"type":"session_meta","payload":{"originator":"Codex Desktop"}}',
          '{"type":"event_msg","payload":{"type":"agent_message","message":"<EXTERNAL SESSION IMPORTED>"}}',
          '{"type":"event_msg","payload":{"type":"task_complete","turn_id":"external-import-turn-4"}}',
        ].join('\n'),
      );
      expect(codexProvider.isAdoptableGlobalSession?.(file)).toBe(false);
    });

    it('is true for a real, live session transcript', () => {
      const file = writeTmpFile(
        [
          '{"type":"session_meta","payload":{"originator":"codex_cli"}}',
          '{"type":"event_msg","payload":{"type":"task_complete","turn_id":"01a01cdc-f3ab-7513-9bce-3f119e29bb08"}}',
        ].join('\n'),
      );
      expect(codexProvider.isAdoptableGlobalSession?.(file)).toBe(true);
    });

    it('is true when the file does not exist', () => {
      expect(codexProvider.isAdoptableGlobalSession?.('/nonexistent/path.jsonl')).toBe(true);
    });

    it('finds the marker even when it only appears past a large head (tail-only read)', () => {
      const padding = 'x'.repeat(20_000);
      const file = writeTmpFile(
        `{"padding":"${padding}"}\n{"type":"event_msg","payload":{"type":"task_complete","turn_id":"external-import-turn-0"}}`,
      );
      expect(codexProvider.isAdoptableGlobalSession?.(file)).toBe(false);
    });
  });
});
