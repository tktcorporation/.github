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
// 外の worktree は decision:block の reason でエージェントに知らせる（コマンドはもう実行済み）。exit 2 で stderr にまとめると
// プロジェクトのフックの知らせが additionalContext から外れるので、両方を JSON で返す
const output: Record<string, unknown> = {};
if (found !== null) Object.assign(output, { decision: 'block', reason: strayWorktreeMessage(found) });
if (notes.length > 0)
  output.hookSpecificOutput = { hookEventName: 'PostToolUse', additionalContext: notes.join('\n\n') };
if (Object.keys(output).length > 0) console.log(JSON.stringify(output));
