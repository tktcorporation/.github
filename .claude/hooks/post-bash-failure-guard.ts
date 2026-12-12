#!/usr/bin/env bun
// 失敗した Bash（終了コードが 0 以外）の後にも、.claude/worktrees の外に増えた worktree を知らせる。
// Claude Code は失敗した Bash では PostToolUse ではなく PostToolUseFailure を出すので、post-bash-guard だけでは見えない。
import { strayWorktreeMessage, strayWorktrees } from './worktree-placement.ts';

let input: unknown = null;
try {
  input = JSON.parse(await Bun.stdin.text());
} catch {
  process.exit(0);
}
const found = await strayWorktrees(input).catch(() => null);
if (found !== null) {
  // PostToolUseFailure の exit 2 は stderr をエージェントに見せる
  console.error(strayWorktreeMessage(found));
  process.exit(2);
}
