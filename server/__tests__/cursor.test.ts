import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, expect, it } from 'vitest';

import { cursorProvider } from '../src/providers/hook/cursor/cursor.js';

describe('cursorProvider', () => {
  describe('identity', () => {
    it('has kind "hook"', () => {
      expect(cursorProvider.kind).toBe('hook');
    });
    it('has id "cursor"', () => {
      expect(cursorProvider.id).toBe('cursor');
    });
    it('has a displayName', () => {
      expect(cursorProvider.displayName).toBe('Cursor');
    });
    it('has protocolVersion 1', () => {
      expect(cursorProvider.protocolVersion).toBe(1);
    });
    it('treats Task as a sub-agent + permission-exempt tool', () => {
      expect(cursorProvider.subagentToolNames.has('Task')).toBe(true);
      expect(cursorProvider.permissionExemptTools.has('Task')).toBe(true);
      expect(cursorProvider.permissionExemptTools.has('AskQuestion')).toBe(true);
    });
    it('has no reading-tools split (defaults to the typing animation)', () => {
      expect(cursorProvider.readingTools.size).toBe(0);
    });
    it('has a terminalNamePrefix', () => {
      expect(cursorProvider.terminalNamePrefix).toBe('Cursor Agent');
    });
    it('does not use a caller-assigned session id', () => {
      expect(cursorProvider.usesCallerAssignedSessionId).toBeFalsy();
    });
    it('has no linked TeamProvider (Agent Teams is Claude-only)', () => {
      expect(cursorProvider.team).toBeUndefined();
    });
    it('returns a single agent-transcripts dir for a workspace', () => {
      const dirs = cursorProvider.getSessionDirs?.('/some/workspace');
      expect(dirs?.length).toBe(1);
      expect(dirs?.[0]).toMatch(/\.cursor[/\\]projects[/\\].+[/\\]agent-transcripts$/);
    });
    it('encodes the workspace path WITHOUT a leading dash (Cursor strips the leading separator; Claude keeps it)', () => {
      // Regression test: verified against a real ~/.cursor/projects/ install --
      // every real entry there is e.g. "Users-renato-Documents-..." never
      // "-Users-renato-Documents-...". Reusing Claude's normalizeProjectPath
      // unmodified (which DOES keep the leading dash, matching Claude's own
      // ~/.claude/projects/-Users-... convention) made resolveTranscriptPath
      // look in a directory that can never exist, permanently stranding every
      // Cursor agent in hooks-only mode (empty jsonlFile -- Summary/History
      // always read "no transcript found").
      const dirs = cursorProvider.getSessionDirs?.('/Users/nobody/Projects/unique-test-workspace-xyz');
      expect(dirs?.[0]).toBe(
        path.join(
          os.homedir(),
          '.cursor',
          'projects',
          'Users-nobody-Projects-unique-test-workspace-xyz',
          'agent-transcripts',
        ),
      );
    });
    it('lists nested <uuid>/<uuid>.jsonl transcripts in a workspace session dir', () => {
      const sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pxl-cursor-sessions-'));
      try {
        const sessionId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
        fs.mkdirSync(path.join(sessionDir, sessionId));
        const transcript = path.join(sessionDir, sessionId, `${sessionId}.jsonl`);
        fs.writeFileSync(transcript, '{}\n');
        fs.mkdirSync(path.join(sessionDir, 'empty-session'));
        expect(cursorProvider.listWorkspaceSessions?.(sessionDir)).toEqual([transcript]);
      } finally {
        fs.rmSync(sessionDir, { recursive: true, force: true });
      }
    });
  });

  describe('buildLaunchCommand', () => {
    it('launches cursor-agent with no args by default', () => {
      const launch = cursorProvider.buildLaunchCommand?.('unused', '/cwd');
      expect(launch?.command).toBe('cursor-agent');
      expect(launch?.args).toEqual([]);
    });
    it('adds the --force flag when bypassing permissions', () => {
      const launch = cursorProvider.buildLaunchCommand?.('unused', '/cwd', {
        bypassPermissions: true,
      });
      expect(launch?.args).toEqual(['--force']);
    });
  });

  describe('buildResumeCommand', () => {
    it('opens the requested Cursor Agent session', () => {
      expect(cursorProvider.buildResumeCommand?.('session-123', '/cwd')).toEqual({
        command: 'cursor-agent',
        args: ['--resume', 'session-123'],
        env: { PWD: '/cwd' },
      });
    });
  });

  describe('normalizeHookEvent', () => {
    it('returns null when hook_event_name is missing', () => {
      expect(cursorProvider.normalizeHookEvent({ session_id: 'x' })).toBeNull();
    });
    it('returns null when neither session_id nor conversation_id is present', () => {
      expect(cursorProvider.normalizeHookEvent({ hook_event_name: 'stop' })).toBeNull();
    });
    it('falls back to conversation_id when session_id is absent', () => {
      const result = cursorProvider.normalizeHookEvent({
        hook_event_name: 'stop',
        conversation_id: 'conv-1',
      });
      expect(result?.sessionId).toBe('conv-1');
    });
    it('returns null for unknown hook event names', () => {
      expect(
        cursorProvider.normalizeHookEvent({ hook_event_name: 'somethingWeird', session_id: 'x' }),
      ).toBeNull();
    });
    it('returns null for userPromptSubmit (no normalized kind exists for it)', () => {
      expect(
        cursorProvider.normalizeHookEvent({ hook_event_name: 'userPromptSubmit', session_id: 'x' }),
      ).toBeNull();
    });

    it('normalizes preToolUse (camelCase) with tool_name + tool_input', () => {
      const result = cursorProvider.normalizeHookEvent({
        hook_event_name: 'preToolUse',
        session_id: 'sess-1',
        tool_name: 'Edit',
        tool_input: { path: '/a/b.ts' },
      });
      expect(result?.sessionId).toBe('sess-1');
      expect(result?.event.kind).toBe('toolStart');
      if (result?.event.kind === 'toolStart') {
        expect(result.event.toolName).toBe('Edit');
        expect(result.event.toolId.startsWith('hook-')).toBe(true);
        expect(result.event.input).toEqual({ path: '/a/b.ts' });
      }
    });

    it('accepts PascalCase event names defensively', () => {
      const result = cursorProvider.normalizeHookEvent({
        hook_event_name: 'PreToolUse',
        session_id: 'sess-1',
        tool_name: 'Read',
      });
      expect(result?.event.kind).toBe('toolStart');
    });

    it('defaults toolName to Shell when tool_name is absent on beforeShellExecution', () => {
      const result = cursorProvider.normalizeHookEvent({
        hook_event_name: 'beforeShellExecution',
        session_id: 'sess-1',
      });
      if (result?.event.kind === 'toolStart') {
        expect(result.event.toolName).toBe('Shell');
      } else {
        throw new Error('expected toolStart');
      }
    });

    it('normalizes postToolUse to toolEnd', () => {
      const result = cursorProvider.normalizeHookEvent({
        hook_event_name: 'postToolUse',
        session_id: 'sess-1',
      });
      expect(result?.event.kind).toBe('toolEnd');
    });

    it('normalizes afterFileEdit to toolEnd', () => {
      const result = cursorProvider.normalizeHookEvent({
        hook_event_name: 'afterFileEdit',
        session_id: 'sess-1',
      });
      expect(result?.event.kind).toBe('toolEnd');
    });

    it('normalizes stop to turnEnd', () => {
      const result = cursorProvider.normalizeHookEvent({
        hook_event_name: 'stop',
        session_id: 'sess-1',
      });
      expect(result?.event.kind).toBe('turnEnd');
    });

    it('normalizes subagentStart with subagent_type as toolName', () => {
      const result = cursorProvider.normalizeHookEvent({
        hook_event_name: 'subagentStart',
        session_id: 'sess-1',
        subagent_type: 'reviewer',
      });
      expect(result?.event.kind).toBe('subagentStart');
      if (result?.event.kind === 'subagentStart') {
        expect(result.event.toolName).toBe('reviewer');
        expect(result.event.toolId.startsWith('hook-sub-reviewer-')).toBe(true);
      }
    });

    it('normalizes subagentStop to subagentEnd', () => {
      const result = cursorProvider.normalizeHookEvent({
        hook_event_name: 'subagentStop',
        session_id: 'sess-1',
      });
      expect(result?.event.kind).toBe('subagentEnd');
    });

    it('normalizes sessionStart deriving cwd from workspace_roots when cwd is absent', () => {
      const result = cursorProvider.normalizeHookEvent({
        hook_event_name: 'sessionStart',
        session_id: 'sess-1',
        source: 'startup',
        workspace_roots: ['/home/u/project'],
      });
      expect(result?.event.kind).toBe('sessionStart');
      if (result?.event.kind === 'sessionStart') {
        expect(result.event.source).toBe('startup');
        expect(result.event.cwd).toBe('/home/u/project');
      }
    });

    it('normalizes sessionStart preferring explicit cwd over workspace_roots', () => {
      const result = cursorProvider.normalizeHookEvent({
        hook_event_name: 'sessionStart',
        session_id: 'sess-1',
        cwd: '/explicit/cwd',
        workspace_roots: ['/home/u/project'],
      });
      if (result?.event.kind === 'sessionStart') {
        expect(result.event.cwd).toBe('/explicit/cwd');
      } else {
        throw new Error('expected sessionStart');
      }
    });

    it('normalizes sessionEnd with reason', () => {
      const result = cursorProvider.normalizeHookEvent({
        hook_event_name: 'sessionEnd',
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
    it('formats Read using path/file_path/target_file fallbacks', () => {
      expect(cursorProvider.formatToolStatus('Read', { path: '/a/b/foo.ts' })).toBe(
        'Reading foo.ts',
      );
      expect(cursorProvider.formatToolStatus('Read', { file_path: '/a/b/bar.ts' })).toBe(
        'Reading bar.ts',
      );
      expect(cursorProvider.formatToolStatus('Read', { target_file: '/a/b/baz.ts' })).toBe(
        'Reading baz.ts',
      );
    });
    it('formats Edit and StrReplace identically', () => {
      expect(cursorProvider.formatToolStatus('Edit', { path: '/a/foo.ts' })).toBe('Editing foo.ts');
      expect(cursorProvider.formatToolStatus('StrReplace', { path: '/a/foo.ts' })).toBe(
        'Editing foo.ts',
      );
    });
    it('formats Write and Delete as "Writing"', () => {
      expect(cursorProvider.formatToolStatus('Write', { path: '/a/foo.ts' })).toBe(
        'Writing foo.ts',
      );
      expect(cursorProvider.formatToolStatus('Delete', { path: '/a/foo.ts' })).toBe(
        'Writing foo.ts',
      );
    });
    it('formats EditNotebook', () => {
      expect(cursorProvider.formatToolStatus('EditNotebook', {})).toBe('Editing notebook');
    });
    it('formats Shell and Bash identically via the command field', () => {
      expect(cursorProvider.formatToolStatus('Shell', { command: 'ls -la' })).toBe(
        'Running: ls -la',
      );
      expect(cursorProvider.formatToolStatus('Bash', { command: 'ls -la' })).toBe(
        'Running: ls -la',
      );
    });
    it('formats Glob, Grep, SemanticSearch, WebFetch, WebSearch', () => {
      expect(cursorProvider.formatToolStatus('Glob', {})).toBe('Searching files');
      expect(cursorProvider.formatToolStatus('Grep', {})).toBe('Searching code');
      expect(cursorProvider.formatToolStatus('SemanticSearch', {})).toBe('Semantic search');
      expect(cursorProvider.formatToolStatus('WebFetch', {})).toBe('Fetching web content');
      expect(cursorProvider.formatToolStatus('WebSearch', {})).toBe('Searching the web');
    });
    it('formats Task/Agent with a description, falling back to "Running subtask"', () => {
      expect(cursorProvider.formatToolStatus('Task', { description: 'fix the bug' })).toBe(
        'Subtask: fix the bug',
      );
      expect(cursorProvider.formatToolStatus('Agent', {})).toBe('Running subtask');
    });
    it('formats AskQuestion, TodoWrite, GenerateImage, ReadLints', () => {
      expect(cursorProvider.formatToolStatus('AskQuestion', {})).toBe('Waiting for your answer');
      expect(cursorProvider.formatToolStatus('TodoWrite', {})).toBe('Updating todo list');
      expect(cursorProvider.formatToolStatus('GenerateImage', {})).toBe('Generating image');
      expect(cursorProvider.formatToolStatus('ReadLints', {})).toBe('Checking lints');
    });
    it('falls back to "Using X" for unknown tools', () => {
      expect(cursorProvider.formatToolStatus('FancyTool', {})).toBe('Using FancyTool');
    });
    it('handles undefined input', () => {
      expect(cursorProvider.formatToolStatus('Read', undefined)).toBe('Reading ');
    });
  });

  describe('resolveTranscriptPath', () => {
    it('returns undefined when no matching file exists on disk', () => {
      expect(
        cursorProvider.resolveTranscriptPath?.('nonexistent-session-id', '/nonexistent/cwd'),
      ).toBeUndefined();
    });
  });
});
