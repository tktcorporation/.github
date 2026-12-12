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
  test('正式な綴りのオプションを読み飛ばして作成先を返す', () => {
    expect(worktreeAddPath(['-b', 'topic', '.claude/worktrees/topic', 'origin/main'])).toBe(
      '.claude/worktrees/topic',
    );
    expect(worktreeAddPath(['-B', 'topic', '--lock', '--reason', 'wip', '.claude/worktrees/t'])).toBe(
      '.claude/worktrees/t',
    );
    expect(worktreeAddPath(['--detach', '-f', '.claude/worktrees/d', 'HEAD'])).toBe('.claude/worktrees/d');
    expect(worktreeAddPath(['--lock', '--reason=wip', '.claude/worktrees/r'])).toBe('.claude/worktrees/r');
    expect(worktreeAddPath(['./.claude/worktrees/a'])).toBe('.claude/worktrees/a');
    expect(worktreeAddPath(['.claude/worktrees/../../../outside'])).toBe('../outside');
  });

  test('git の解析と読み違えうる書き方は undefined（呼び出し側で止める）', () => {
    // 長いオプションの前置き（git は --reas を --reason と読む）
    expect(worktreeAddPath(['--lock', '--reas', '.claude/worktrees/x', '../outside'])).toBeUndefined();
    // 短いオプションの束・値の詰め書き
    expect(worktreeAddPath(['-fb', 'topic', '.claude/worktrees/x'])).toBeUndefined();
    expect(worktreeAddPath(['-btopic', '../outside'])).toBeUndefined();
    // オプションの終わりの印
    expect(worktreeAddPath(['--end-of-options', '-x', '.claude/worktrees/a'])).toBeUndefined();
    expect(worktreeAddPath(['--', '.claude/worktrees/y'])).toBeUndefined();
    // 動的な語（展開後に何語に分かれるか分からない）
    expect(worktreeAddPath(['-b', undefined, '.claude/worktrees/y'])).toBeUndefined();
    expect(worktreeAddPath([undefined, '.claude/worktrees/a'])).toBeUndefined();
    // glob（シェルが展開し、.[.] が .. になりうる）
    expect(worktreeAddPath(['.claude/worktrees/.[.]/.[.]/empty'])).toBeUndefined();
    expect(worktreeAddPath(['.claude/worktrees/.?/.?/empty'])).toBeUndefined();
    expect(worktreeAddPath(['.claude/worktrees/*'])).toBeUndefined();
    expect(worktreeAddPath(['--lock', '--reason', '--[ar]*', '.claude/worktrees/y', '../evil'])).toBeUndefined();
    expect(worktreeAddPath(['-b', 't*', '.claude/worktrees/y'])).toBeUndefined();
    // 位置引数の数が合わない
    expect(worktreeAddPath(['-b', 'topic'])).toBeUndefined();
    expect(worktreeAddPath(['.claude/worktrees/a', 'HEAD', 'extra'])).toBeUndefined();
  });
});
