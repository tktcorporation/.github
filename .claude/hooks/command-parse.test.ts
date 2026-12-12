import { describe, expect, test } from 'bun:test';
import { gitTarget, isPlainWorktreeAdd, parseCommands } from './command-parse.ts';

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

/** `git worktree add ...` を解析し、平易な形として許すかを返す。 */
function plainWorktreeAdd(source: string): boolean {
  const result = parseCommands(source, '/work');
  if (result.kind !== 'parsed') return false;
  const command = result.commands.find((entry) => entry.name === 'git');
  if (!command) throw new Error(`no git command: ${source}`);
  return isPlainWorktreeAdd(gitTarget(command).args.slice(1), command.source, source);
}

describe('isPlainWorktreeAdd', () => {
  test('正式な綴りのオプションと .claude/worktrees/<name> は許す', () => {
    expect(plainWorktreeAdd('git worktree add -b topic .claude/worktrees/topic origin/main')).toBe(true);
    expect(plainWorktreeAdd('git worktree add -B topic --lock --reason wip .claude/worktrees/t')).toBe(true);
    expect(plainWorktreeAdd("git worktree add --lock --reason 'work in progress' .claude/worktrees/t")).toBe(
      true,
    );
    expect(plainWorktreeAdd('git worktree add --detach -f .claude/worktrees/d HEAD')).toBe(true);
    expect(plainWorktreeAdd('git worktree add --lock --reason=wip .claude/worktrees/r')).toBe(true);
  });

  test('作成先が正規形でなければ止める', () => {
    expect(plainWorktreeAdd('git worktree add ../outside')).toBe(false);
    expect(plainWorktreeAdd('git worktree add ./.claude/worktrees/a')).toBe(false);
    expect(plainWorktreeAdd('git worktree add .claude/worktrees/')).toBe(false);
    expect(plainWorktreeAdd('git worktree add .claude/worktrees/..')).toBe(false);
    expect(plainWorktreeAdd('git worktree add .claude/worktrees/x/../../../outside')).toBe(false);
  });

  test('git の解析と読み違えうるオプションは止める', () => {
    expect(plainWorktreeAdd('git worktree add --lock --reas .claude/worktrees/x ../outside')).toBe(false);
    expect(plainWorktreeAdd('git worktree add -fb topic .claude/worktrees/x')).toBe(false);
    expect(plainWorktreeAdd('git worktree add -btopic ../outside')).toBe(false);
    expect(plainWorktreeAdd('git worktree add --end-of-options -x .claude/worktrees/a')).toBe(false);
    expect(plainWorktreeAdd('git worktree add -- .claude/worktrees/y')).toBe(false);
  });

  test('bash が展開・結合する綴りは止める', () => {
    expect(plainWorktreeAdd('git worktree add .claude/worktrees/.[.]/.[.]/empty')).toBe(false);
    expect(plainWorktreeAdd('git worktree add --lock --reason --[ar]* .claude/worktrees/y ../evil')).toBe(
      false,
    );
    expect(plainWorktreeAdd('git worktree add -b x .claude/worktrees/x\\\n/../../../outside')).toBe(false);
    expect(plainWorktreeAdd('git worktree add -b $B .claude/worktrees/y')).toBe(false);
    for (const separator of ['\r', '\v', '\f']) {
      expect(plainWorktreeAdd(`git worktree add .claude/worktrees/x${separator}/../../../../evil`)).toBe(false);
      // パーサーは `#` 以降をコメントにするが、bash では `x<CR>#/../..` が 1 語になる
      expect(plainWorktreeAdd(`git worktree add .claude/worktrees/x${separator}#/../../../../evil`)).toBe(false);
    }
    expect(plainWorktreeAdd('git worktree add .claude/worktrees/x # 作業用')).toBe(true);
    // 同じスクリプトの別のコマンドにある日本語やバックスラッシュでは止めない
    expect(plainWorktreeAdd('git worktree add -b t .claude/worktrees/t && echo 完了')).toBe(true);
    expect(plainWorktreeAdd('git worktree add -b t .claude/worktrees/t && printf %s\\n done')).toBe(true);
    expect(plainWorktreeAdd('cd /repo\ngit worktree add -b t .claude/worktrees/t')).toBe(true);
    expect(plainWorktreeAdd('git worktree add -b {x,--reason} .claude/worktrees/y ../e')).toBe(false);
    expect(plainWorktreeAdd('git worktree add ".claude/worktrees/a"')).toBe(false);
    expect(plainWorktreeAdd('git worktree add ~/w')).toBe(false);
  });

  test('位置引数の数が合わなければ止める', () => {
    expect(plainWorktreeAdd('git worktree add -b topic')).toBe(false);
    expect(plainWorktreeAdd('git worktree add .claude/worktrees/a HEAD extra')).toBe(false);
  });
});
