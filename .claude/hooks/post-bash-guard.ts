#!/usr/bin/env bun
// Bash の後に .claude/hooks/project/post-bash/ のフックを走らせ、.claude/worktrees の外に増えた worktree を知らせる。
import { projectPostNotes } from './project-post-hooks.ts';
import { strayWorktreeMessage, strayWorktrees } from './worktree-placement.ts';

const text = await Bun.stdin.text();
let input: unknown = null;
try {
  input = JSON.parse(text);
} catch {
  // 解釈できない入力では worktree の確認を飛ばし、プロジェクトのフックだけ走らせる
}
const notes = await projectPostNotes('post-bash', text);
const found = await strayWorktrees(input).catch(() => null);
if (found !== null) {
  // PostToolUse の exit 2 は stderr をエージェントに見せる（コマンドはもう実行済み）。プロジェクトのフックの知らせも一緒に出す
  console.error([strayWorktreeMessage(found), ...notes].join('\n\n'));
  process.exit(2);
}
if (notes.length > 0)
  console.log(
    JSON.stringify({
      hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: notes.join('\n\n') },
    }),
  );
