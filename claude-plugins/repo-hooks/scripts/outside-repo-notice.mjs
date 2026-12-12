#!/usr/bin/env node
// cwd がリポジトリの外のまま git・gh や GitHub のツールを使うときに、リポジトリの hooks が動いていないことを
// Claude と利用者に知らせる。止めはしない。対象を推し量らないので、リポジトリの外の操作は hooks の検査を通らず、
// 最後の守りはリポジトリの git の pre-push と CI の必須チェックになる。
//
// 知らせるのは、cwd がどのリポジトリの中でもなく、cwd の直下に hooks を持つリポジトリがあるときだけ
// （プロジェクトのスレッドの作業ディレクトリ）。Claude には毎回、利用者にはセッションで 1 回知らせる。

import { realpathSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { firstTimeInSession, governedChildren, nativeHooksActive, ownersFrom, resolveRepoRoots } from './lib.mjs';
import { cdCommand, handleCrashes, list, say, writeHookOutput } from './message.mjs';

/** git か gh をコマンドとして含むか。どのリポジトリかは読まない（知らせるかどうかだけに使う）。 */
const GIT_OR_GH = /(?:^|[\s;&|(`$/"'])(?:git|gh)(?=[\s;&|)"']|$)/;

/** 知らせる文。知らせなくてよければ null。 */
export function noticeFor(input, env = process.env) {
  if (input?.tool_name === 'Bash' && !GIT_OR_GH.test(String(input?.tool_input?.command ?? ''))) return null;
  // Claude Code 自身がフォルダの hooks を動かすセッションでは中継しないので、cd しても変わらない。
  if (nativeHooksActive(env.CLAUDE_PROJECT_DIR, env)) return null;
  const owners = ownersFrom(env);
  if (resolveRepoRoots(input, owners).length > 0) return null;
  const children = governedChildren(input?.cwd, owners);
  if (children.length === 0) return null;
  const hints = children.map(cdCommand).filter(Boolean);
  const where = hints.length > 0 ? list(hints, ' or ') : say`\`cd\` into the repository`;
  return say`This call ran without the repository hooks, because the working directory ${input.cwd} is outside the repositories (${list(children.map((dir) => basename(dir)))}). Repository hooks check a call only when its working directory is inside the repository. Before further git, gh or GitHub tool calls, run ${where} as its own command in the main session; a subagent's working directory goes back after each call, so its calls are checked only by the repository's git pre-push hook and CI.`;
}

function readStdin() {
  return new Promise((done, fail) => {
    const chunks = [];
    process.stdin.on('data', (chunk) => chunks.push(chunk));
    process.stdin.on('end', () => done(Buffer.concat(chunks).toString('utf8')));
    process.stdin.on('error', fail);
  });
}

async function main() {
  let input;
  try {
    input = JSON.parse(await readStdin());
  } catch {
    process.exit(0);
  }
  const text = noticeFor(input);
  if (!text) process.exit(0);
  const systemMessage = firstTimeInSession(text, input, process.env) ? say`repo hooks did not run: ${text}` : undefined;
  writeHookOutput({ hookEventName: 'PreToolUse', additionalContext: text, systemMessage });
}

function realpathOrNull(path) {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

if (process.argv[1] && realpathOrNull(resolve(process.argv[1])) === realpathOrNull(fileURLToPath(import.meta.url))) await main().catch(handleCrashes(0, { quiet: true }));
