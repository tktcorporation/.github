import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { $ } from 'bun';
import { isPlacedWorktree, parseWorktreeList, recordWorktreeBaseline, strayWorktrees } from './worktree-placement.ts';

let root: string;
let repo: string;
const savedProjectDir = process.env.CLAUDE_PROJECT_DIR;
const input = (cwd = repo) => ({ session_id: 's1', cwd });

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
  test('基準より後に .claude/worktrees の外へ作った worktree を一度だけ返す', async () => {
    await recordWorktreeBaseline(input());
    await $`git -C ${repo} worktree add -q ${join(root, 'outside')}`.quiet();
    const found = await strayWorktrees(input());
    expect(found?.stray.map((path) => path.endsWith('/outside'))).toEqual([true]);
    expect(await strayWorktrees(input())).toBeNull();
  });

  test('消して同じ場所に作り直したものは、基準にあったものでも知らせ済みでも返す', async () => {
    await $`git -C ${repo} worktree add -q ${join(root, 'human')}`.quiet();
    await recordWorktreeBaseline(input());
    await $`git -C ${repo} worktree add -q ${join(root, 'out')}`.quiet();
    expect((await strayWorktrees(input()))?.stray.length).toBe(1);
    await $`git -C ${repo} worktree remove ${join(root, 'out')} && git -C ${repo} worktree remove ${join(root, 'human')}`.quiet();
    expect(await strayWorktrees(input())).toBeNull();
    await $`git -C ${repo} worktree add -q -b again ${join(root, 'out')} && git -C ${repo} worktree add -q -b h ${join(root, 'human')}`.quiet();
    expect((await strayWorktrees(input()))?.stray.length).toBe(2);
  });

  test('.claude/worktrees/<name> に作ったものは返さない', async () => {
    await recordWorktreeBaseline(input());
    await $`git -C ${repo} worktree add -q -b t .claude/worktrees/t`.quiet();
    expect(await strayWorktrees(input())).toBeNull();
  });

  test('.claude/worktrees がシンボリックリンクでも、その下に作ったものは返さない', async () => {
    mkdirSync(join(repo, '.claude'));
    mkdirSync(join(root, 'store'));
    symlinkSync(join(root, 'store'), join(repo, '.claude', 'worktrees'));
    await recordWorktreeBaseline(input());
    await $`git -C ${repo} worktree add -q -b t .claude/worktrees/t`.quiet();
    expect(await strayWorktrees(input())).toBeNull();
  });

  test('入れ子に作ったものは返す', async () => {
    await recordWorktreeBaseline(input());
    await $`git -C ${repo} worktree add -q -b a .claude/worktrees/a`.quiet();
    await $`git -C ${join(repo, '.claude/worktrees/a')} worktree add -q -b n .claude/worktrees/n`.quiet();
    const found = await strayWorktrees(input(join(repo, '.claude/worktrees/a')));
    expect(found?.stray.length).toBe(1);
  });

  test('.claude/worktrees/feat/x のような深さに作ったものは返さない', async () => {
    await recordWorktreeBaseline(input());
    await $`git -C ${repo} worktree add -q -b feat/x .claude/worktrees/feat/x`.quiet();
    expect(await strayWorktrees(input())).toBeNull();
  });

  test('worktree を含まないコマンドの後に増えたもの（人の道具が作ったもの）は返さず、以後も返さない', async () => {
    await recordWorktreeBaseline(input());
    await $`git -C ${repo} worktree add -q ${join(root, 'herdr')}`.quiet();
    expect(await strayWorktrees({ ...input(), tool_input: { command: 'bun test' } })).toBeNull();
    expect(await strayWorktrees({ ...input(), tool_input: { command: 'git worktree list' } })).toBeNull();
    await $`git -C ${repo} worktree add -q ${join(root, 'mine')}`.quiet();
    const found = await strayWorktrees({ ...input(), tool_input: { command: `git worktree add ${join(root, 'mine')}` } });
    expect(found?.stray.map((path) => path.endsWith('/mine'))).toEqual([true]);
  });

  test('同時に走っても同じ worktree は一度だけ返す', async () => {
    await recordWorktreeBaseline(input());
    await $`git -C ${repo} worktree add -q ${join(root, 'outside')}`.quiet();
    const results = await Promise.all([strayWorktrees(input()), strayWorktrees(input()), strayWorktrees(input())]);
    expect(results.filter((result) => result !== null).length).toBe(1);
  });

  test('基準を取る前からある worktree は返さない', async () => {
    await $`git -C ${repo} worktree add -q ${join(root, 'human')}`.quiet();
    await recordWorktreeBaseline(input());
    expect(await strayWorktrees(input())).toBeNull();
  });

  test('Bash の後では基準を作らない（そのコマンドが作ったものを基準に入れない）', async () => {
    await $`git -C ${repo} worktree add -q ${join(root, 'early')}`.quiet();
    expect(await strayWorktrees(input())).toBeNull();
    await recordWorktreeBaseline(input());
    expect(await strayWorktrees(input())).toBeNull();
  });

  test('CLAUDE_PROJECT_DIR があれば cwd が git の外でもそのリポジトリを見る', async () => {
    process.env.CLAUDE_PROJECT_DIR = repo;
    await recordWorktreeBaseline(input(root));
    await $`git -C ${repo} worktree add -q ${join(root, 'outside')}`.quiet();
    expect((await strayWorktrees(input(root)))?.stray.length).toBe(1);
  });

  test('セッション ID が無ければ何もしない', async () => {
    await recordWorktreeBaseline({ cwd: repo });
    await $`git -C ${repo} worktree add -q ${join(root, 'outside')}`.quiet();
    expect(await strayWorktrees({ cwd: repo })).toBeNull();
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
