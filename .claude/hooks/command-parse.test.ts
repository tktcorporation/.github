import { describe, expect, test } from 'bun:test';
import { parseCommands, worktreeAddPath } from './command-parse.ts';

/** 1 コマンドだけの source を解析し、そのコマンドが受け取る環境変数の名前を返す。 */
function envNames(source: string): string[] {
  const result = parseCommands(source, '/work');
  if (result.kind !== 'parsed') throw new Error(`parse failed: ${source}`);
  const [command] = result.commands;
  if (!command) throw new Error(`no command: ${source}`);
  return [...command.env.keys()].sort();
}

describe('env の環境変数の扱い', () => {
  test('env -i はそれまでに積んだ環境変数を捨てる', () => {
    expect(envNames('FOO=1 env -i BAR=2 git status')).toEqual(['BAR']);
    expect(envNames('FOO=1 env --ignore-environment git status')).toEqual([]);
  });

  test('env -0 は環境変数を捨てない', () => {
    expect(envNames('FOO=1 env -0 BAR=2 git status')).toEqual(['BAR', 'FOO']);
  });
});

describe('worktreeAddPath', () => {
  test('値付きオプションを読み飛ばして作成先を返す', () => {
    expect(worktreeAddPath(['-b', 'topic', '.claude/worktrees/topic', 'origin/main'])).toBe(
      '.claude/worktrees/topic',
    );
    expect(worktreeAddPath(['-B', 'topic', '--reason', 'wip', '.claude/worktrees/t'])).toBe(
      '.claude/worktrees/t',
    );
    expect(worktreeAddPath(['--detach', '-f', '.claude/worktrees/d'])).toBe('.claude/worktrees/d');
    expect(worktreeAddPath(['-fb', 'topic', '.claude/worktrees/x'])).toBe('.claude/worktrees/x');
    expect(worktreeAddPath(['--', '.claude/worktrees/y'])).toBe('.claude/worktrees/y');
    expect(worktreeAddPath(['--end-of-options', '-x', '.claude/worktrees/a'])).toBe('-x');
    expect(worktreeAddPath(['--lock', '--reas', '.claude/worktrees/x', '../outside'])).toBe(
      '../outside',
    );
    expect(worktreeAddPath(['--lock', '--r', 'wip', '.claude/worktrees/z'])).toBe(
      '.claude/worktrees/z',
    );
  });

  test('作成先を正規化する', () => {
    expect(worktreeAddPath(['./.claude/worktrees/a'])).toBe('.claude/worktrees/a');
    expect(worktreeAddPath(['.claude/worktrees/../../../outside'])).toBe('../outside');
  });

  test('作成先が無い・動的なときは undefined', () => {
    expect(worktreeAddPath(['-b', 'topic'])).toBeUndefined();
    expect(worktreeAddPath([undefined, '.claude/worktrees/a'])).toBeUndefined();
  });
});
