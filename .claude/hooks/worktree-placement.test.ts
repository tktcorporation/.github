import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { $ } from 'bun';
import { isPlacedWorktree, parseWorktreeList, recordWorktreeSnapshot, strayWorktrees } from './worktree-placement.ts';

let root: string;
let repo: string;
const savedProjectDir = process.env.CLAUDE_PROJECT_DIR;
const input = (cwd = repo) => ({ session_id: 's1', tool_use_id: 't1', cwd });

beforeEach(async () => {
  delete process.env.CLAUDE_PROJECT_DIR;
  root = mkdtempSync(join(tmpdir(), 'worktree-placement-'));
  repo = join(root, 'repo');
  await $`git init -q ${repo} && git -C ${repo} -c user.email=t@example.com -c user.name=t commit -q --allow-empty -m init`.quiet();
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  if (savedProjectDir === undefined) delete process.env.CLAUDE_PROJECT_DIR;
  else process.env.CLAUDE_PROJECT_DIR = savedProjectDir;
});

describe('strayWorktrees', () => {
  test('このコマンドの間に .claude/worktrees の外へ作った worktree を返し、記録は一度で消える', async () => {
    await recordWorktreeSnapshot(input());
    await $`git -C ${repo} worktree add -q ${join(root, 'outside')}`.quiet();
    const found = await strayWorktrees(input());
    expect(found?.stray.map((path) => path.endsWith('/outside'))).toEqual([true]);
    expect(await strayWorktrees(input())).toBeNull();
  });

  test('コマンドより前からある worktree（合間に人や別の道具が作ったもの）は返さない', async () => {
    await $`git -C ${repo} worktree add -q ${join(root, 'human')}`.quiet();
    await recordWorktreeSnapshot(input());
    expect(await strayWorktrees(input())).toBeNull();
  });

  test('.claude/worktrees/<name> や feat/x のような深さに作ったものは返さない', async () => {
    await recordWorktreeSnapshot(input());
    await $`git -C ${repo} worktree add -q -b t .claude/worktrees/t && git -C ${repo} worktree add -q -b feat/x .claude/worktrees/feat/x`.quiet();
    expect(await strayWorktrees(input())).toBeNull();
  });

  test('.claude/worktrees がシンボリックリンクでも、その下に作ったものは返さない', async () => {
    mkdirSync(join(repo, '.claude'));
    mkdirSync(join(root, 'store'));
    symlinkSync(join(root, 'store'), join(repo, '.claude', 'worktrees'));
    await recordWorktreeSnapshot(input());
    await $`git -C ${repo} worktree add -q -b t .claude/worktrees/t`.quiet();
    expect(await strayWorktrees(input())).toBeNull();
  });

  test('別の worktree の中に入れ子で作ったものは返す', async () => {
    await $`git -C ${repo} worktree add -q -b a .claude/worktrees/a`.quiet();
    const inner = input(join(repo, '.claude/worktrees/a'));
    await recordWorktreeSnapshot(inner);
    await $`git -C ${join(repo, '.claude/worktrees/a')} worktree add -q -b n .claude/worktrees/n`.quiet();
    expect((await strayWorktrees(inner))?.stray.length).toBe(1);
  });

  test('worktree を含まないコマンドの後は返さない（長いコマンドの間に人の道具が作ったもの）', async () => {
    const run = { ...input(), tool_input: { command: 'bun test' } };
    await recordWorktreeSnapshot(run);
    await $`git -C ${repo} worktree add -q ${join(root, 'herdr')}`.quiet();
    expect(await strayWorktrees(run)).toBeNull();
    const add = { ...input(), tool_use_id: 't2', tool_input: { command: `git worktree add ${join(root, 'mine')}` } };
    await recordWorktreeSnapshot(add);
    await $`git -C ${repo} worktree add -q ${join(root, 'mine')}`.quiet();
    expect((await strayWorktrees(add))?.stray.map((path) => path.endsWith('/mine'))).toEqual([true]);
  });

  test('直前の記録が無ければ返さない（tool_use_id の無いエージェントや、記録の前に作ったもの）', async () => {
    await $`git -C ${repo} worktree add -q ${join(root, 'early')}`.quiet();
    expect(await strayWorktrees(input())).toBeNull();
    await recordWorktreeSnapshot({ cwd: repo });
    await $`git -C ${repo} worktree add -q ${join(root, 'later')}`.quiet();
    expect(await strayWorktrees({ cwd: repo })).toBeNull();
  });

  test('CLAUDE_PROJECT_DIR があれば cwd が git の外でもそのリポジトリを見る', async () => {
    process.env.CLAUDE_PROJECT_DIR = repo;
    await recordWorktreeSnapshot(input(root));
    await $`git -C ${repo} worktree add -q ${join(root, 'outside')}`.quiet();
    expect((await strayWorktrees(input(root)))?.stray.length).toBe(1);
  });
});

test('isPlacedWorktree はまだ無いパスでも祖先のシンボリックリンクを解いて比べる', () => {
  mkdirSync(join(repo, '.claude'));
  mkdirSync(join(root, 'store'));
  symlinkSync(join(root, 'store'), join(repo, '.claude', 'worktrees'));
  symlinkSync(repo, join(root, 'link'));
  expect(isPlacedWorktree(join(root, 'link', '.claude', 'worktrees', 't'), repo)).toBe(true);
  expect(isPlacedWorktree(join(root, 'store', 't'), join(root, 'link'))).toBe(true);
  expect(isPlacedWorktree(join(root, 'link', 'elsewhere'), repo)).toBe(false);
});

test('parseWorktreeList は -z と改行区切りの両方を読む', () => {
  expect(parseWorktreeList('worktree /a\0HEAD 1\0branch x\0\0worktree /b c\0detached\0\0', '\0')).toEqual(['/a', '/b c']);
  expect(parseWorktreeList('worktree /a\nHEAD 1\n\nworktree /b\nbare\n', '\n')).toEqual(['/a', '/b']);
});
