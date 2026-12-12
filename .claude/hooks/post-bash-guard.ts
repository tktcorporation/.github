#!/usr/bin/env bun
// Bash の後に、.claude/worktrees の外に増えた worktree を知らせ、.claude/hooks/project/post-bash/ のフックを走らせる。
import { runProjectPostHooks } from './project-post-hooks.ts';
import { strayWorktreeMessage, strayWorktrees } from './worktree-placement.ts';

const text = await Bun.stdin.text();
let input: unknown = null;
try {
  input = JSON.parse(text);
} catch {
  // 解釈できない入力では worktree の確認を飛ばし、プロジェクトのフックだけ走らせる
}
const found = await strayWorktrees(input).catch(() => null);
if (found !== null) {
  // PostToolUse の exit 2 は stderr をエージェントに見せる（コマンドはもう実行済み）
  console.error(strayWorktreeMessage(found));
  process.exit(2);
}
await runProjectPostHooks('post-bash', text);
