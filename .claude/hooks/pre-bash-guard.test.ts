import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

async function runGuard(command: string): Promise<{ code: number; stderr: string }> {
  const cwd = await mkdtemp(join(tmpdir(), 'pre-bash-guard-'));
  try {
    expect(Bun.spawnSync(['git', 'init', '-q'], { cwd }).exitCode).toBe(0);
    const child = Bun.spawn(['bun', join(import.meta.dir, 'pre-bash-guard.ts')], {
      cwd,
      env: { ...process.env, CLAUDE_PROJECT_DIR: cwd },
      stdin: new Blob([
        JSON.stringify({ cwd, session_id: 'worktree-guard', tool_input: { command } }),
      ]),
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    return { code, stderr };
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

test.each([
  'git worktree add .claude/worktrees/feature -b feature origin/main',
  'git worktree add -b feature .claude/worktrees/feature origin/main',
  'git worktree add -B feature --lock --reason wip .claude/worktrees/feature',
  'git worktree add --reason=wip --lock .claude/worktrees/feature',
  'git worktree add -bfeature .claude/worktrees/feature',
  'git worktree add --detach .claude/worktrees/feature HEAD',
  'git worktree add -- .claude/worktrees/feature',
])('.claude/worktrees/ 配下への作成は、オプションの位置によらず通す: %s', async (command) => {
  const { code, stderr } = await runGuard(command);
  expect(stderr).not.toContain('worktreeは');
  expect(code).toBe(0);
});

test.each([
  'git worktree add .worktrees/feature',
  'git worktree add -b feature /tmp/feature origin/main',
  'git worktree add --lock --reason .claude/worktrees/feature /tmp/feature',
  'git worktree add -b feature "$DEST"',
])('.claude/worktrees/ の外、または作成先が決まらない場合は止める: %s', async (command) => {
  const { code, stderr } = await runGuard(command);
  expect(stderr).toContain('worktreeは.claude/worktrees/配下に作成してください。');
  expect(code).toBe(2);
});
