import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { $ } from 'bun';
import { recordWorktreeBaseline, strayWorktrees } from './worktree-placement.ts';

let root: string;
let repo: string;
const input = (sessionId = 's1') => ({ session_id: sessionId, cwd: repo });

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'worktree-placement-'));
  repo = join(root, 'repo');
  await $`git init -q ${repo} && git -C ${repo} -c user.email=t@example.com -c user.name=t commit -q --allow-empty -m init`.quiet();
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('strayWorktrees', () => {
  test('基準より後に .claude/worktrees の外へ作った worktree を返す', async () => {
    await recordWorktreeBaseline(input());
    await $`git -C ${repo} worktree add -q ${join(root, 'outside')}`.quiet();
    const found = await strayWorktrees(input());
    expect(found?.stray.map((path) => path.endsWith('/outside'))).toEqual([true]);
  });

  test('.claude/worktrees/<name> に作ったものは返さない', async () => {
    await recordWorktreeBaseline(input());
    await $`git -C ${repo} worktree add -q -b t .claude/worktrees/t`.quiet();
    expect(await strayWorktrees(input())).toBeNull();
  });

  test('入れ子や linked worktree の中に作ったものは返す', async () => {
    await recordWorktreeBaseline(input());
    await $`git -C ${repo} worktree add -q -b a .claude/worktrees/a`.quiet();
    await $`git -C ${join(repo, '.claude/worktrees/a')} worktree add -q -b n .claude/worktrees/n`.quiet();
    const found = await strayWorktrees({ session_id: 's1', cwd: join(repo, '.claude/worktrees/a') });
    expect(found?.stray.length).toBe(1);
  });

  test('基準を取る前からある worktree は返さない', async () => {
    await $`git -C ${repo} worktree add -q ${join(root, 'human')}`.quiet();
    await recordWorktreeBaseline(input());
    expect(await strayWorktrees(input())).toBeNull();
  });

  test('セッション ID が無ければ何もしない', async () => {
    await recordWorktreeBaseline({ cwd: repo });
    await $`git -C ${repo} worktree add -q ${join(root, 'outside')}`.quiet();
    expect(await strayWorktrees({ cwd: repo })).toBeNull();
  });
});
