#!/usr/bin/env node
// プラグインの hook 1 つ分として、対象のリポジトリの同じ hook をそのリポジトリの中で動かす。
//
// hooks/hooks.json は配布元（このリポジトリ）の .claude/settings.json の hooks から generate-hooks.mjs が作り、
// 各 hook をこのスクリプト経由にしている。matcher・if・onFailure・timeout・async・結果のまとめ方は
// Claude Code 自身がプラグインの hook として処理するので、ここでは次のことだけをする。
//
// 1. 入力の cwd かファイルのパスからリポジトリを決める（lib.mjs の resolveTarget）。対象が無ければ何もしない
//    （リポジトリの外にいることは outside-repo-notice.mjs が知らせる）。hook を持つリポジトリ 2 つにまたがるときは、
//    動かせなかったものとして扱う。
// 2. そのリポジトリ自身の設定が同じ hook を持つときだけ、リポジトリを CLAUDE_PROJECT_DIR にして実行する。
// 3. stdin をそのまま渡し、stdout・stderr・終了コードをそのまま返す。
//
// 使い方: node run-repo-hook.mjs <matcher> <onFailure> <if> <command>
//   matcher・onFailure・if は配布元の hook の値（無ければ空文字）。リポジトリ側の hook と同じものかを比べる。
//   onFailure が block の hook を動かせなかったときは、exit 1 で失敗として返し、止めるかどうかは
//   Claude Code に任せる（イベントごとの扱い、Stop や async で効かないことも含めて Claude Code が決める）。

import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, statSync, truncateSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { declaresHandler, firstTimeInSession, nativeHooksActive, ownersFrom, realpathOrNull, REPOSITORY_OVERRIDES, resolveTarget } from './lib.mjs';
import { handleCrashes, list, say, writeError, writeHookOutput } from './message.mjs';

/**
 * 入力と引数から、何をするかを決める。実行はしない。
 * 返り値は { run: { root, cwd } } か { skip: 理由, block: 止めるか } か { nothing: 理由 }。
 */
export function decide({ input, matcher, onFailure, condition = '', command, env = process.env }) {
  const event = input?.hook_event_name;
  const errors = [];
  // Claude Code 自身がフォルダの hooks を動かしているセッションでは、どのリポジトリも触らない。
  if (nativeHooksActive(env.CLAUDE_PROJECT_DIR, env)) return { nothing: 'Claude Code runs the folder hooks in this session' };
  const owners = ownersFrom(env);
  const block = onFailure === 'block';
  // hook を動かすかはフォルダ単位で決める（設定を持ち、origin が許可した owner のリポジトリ）。
  const target = resolveTarget(input, owners);
  // git が読めないと対象を決められない（黙って通るか、別のリポジトリで動いてしまうため、ほかのパスへは移らない）。
  if (target.unreadable) return { skip: say`${target.cause} at ${target.unreadable}`, block };
  const live = target.roots;
  const roots = live.filter((root) => declaresHandler(root, event, matcher, command, errors, { onFailure, if: condition }));
  // 設定を読めないリポジトリがあるときは、hook を持つかどうかも分からない。
  if (errors.length > 0) return { skip: list(errors, '; '), block };
  if (roots.length === 0) return { nothing: live.length === 0 ? 'no repository to run this hook in' : 'no repository declares this hook' };
  if (roots.length > 1) {
    const names = list(roots.map((root) => basename(root)));
    return { skip: say`could not tell which repository this is for (${names} have this hook); run it from inside one repository`, block };
  }
  const [root] = roots;
  // 子は cwd で動き、bun や lint は cwd とその上の設定ファイルを読む。cwd で対象を決めたときは cwd で、ファイルのパスで決めたときや
  // cwd が消えているときは対象の最上位で動かす。
  const cwd = target.fromCwd && isDirectory(input.cwd) ? input.cwd : root;
  return { run: { root, cwd } };
}

function isDirectory(path) {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function log(record, env) {
  const dataDir = env.CLAUDE_PLUGIN_DATA;
  if (!dataDir) return;
  const file = join(dataDir, 'run-repo-hook.log');
  try {
    mkdirSync(dataDir, { recursive: true });
    if (existsSync(file) && statSync(file).size > 256 * 1024) truncateSync(file, 0);
    appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), ...record })}\n`);
  } catch {
    // 記録できなくても hook の結果は変えない
  }
}

function readStdin() {
  return new Promise((resolveText, reject) => {
    const chunks = [];
    process.stdin.on('data', (chunk) => chunks.push(chunk));
    process.stdin.on('end', () => resolveText(Buffer.concat(chunks)));
    process.stdin.on('error', reject);
  });
}

/**
 * 子へ渡す入力。Claude Code 自身がリポジトリの hooks を動かすときは cwd がリポジトリの中なので、ファイルのパスで
 * リポジトリを決めたときや cwd が消えているときは、入力の cwd も実行する作業ディレクトリにそろえる（配布する hook は入力の cwd から作業ツリーを決める）。
 */
function inputForChild(input, raw, cwd) {
  if (input?.cwd === cwd) return raw;
  return Buffer.from(JSON.stringify({ ...input, cwd }));
}

function childEnv(root, env) {
  const next = { ...env, CLAUDE_PROJECT_DIR: root };
  // プラグイン自身の場所はリポジトリの hook に渡さない。
  delete next.CLAUDE_PLUGIN_ROOT;
  delete next.CLAUDE_PLUGIN_DATA;
  // 対象を決めたときと同じく、子の git もパスのリポジトリを読むようにする。
  for (const name of REPOSITORY_OVERRIDES) delete next[name];
  return next;
}

async function main() {
  const [matcher, onFailure, condition, command] = process.argv.slice(2);
  if (typeof command !== 'string' || command === '') {
    writeError(say`usage: run-repo-hook.mjs <matcher> <onFailure> <if> <command>`);
    process.exit(1);
  }
  const env = process.env;
  const raw = await readStdin();
  let input;
  try {
    input = JSON.parse(raw.toString('utf8'));
  } catch (error) {
    // 失敗として返す。onFailure が block なら Claude Code が止める。
    writeError(say`repo-hooks could not read the hook input: ${error?.message ?? error}`);
    process.exit(1);
  }

  const decision = decide({ input, matcher, onFailure, condition, command, env });
  log({ event: input?.hook_event_name, command, ...decision }, env);
  if (decision.nothing) process.exit(0);
  if (decision.skip) {
    if (decision.block) {
      // 失敗したら止める hook を動かせなかったので、失敗として返す。止めるかは onFailure に従って Claude Code が決める。
      writeError(say`repo hook did not run (${command}): ${decision.skip}`);
      process.exit(1);
    }
    const text = say`repo hooks did not run: ${decision.skip}`;
    if (firstTimeInSession(text, input, env)) writeHookOutput({ systemMessage: text });
    process.exit(0);
  }

  const { root, cwd } = decision.run;
  // Claude Code は Linux では shell 形式の hook を sh で動かす。孫プロセスごと止められるよう別のグループにする。
  const child = spawn('sh', ['-c', command], { cwd, env: childEnv(root, env), stdio: ['pipe', 'inherit', 'inherit'], detached: true });
  const stop = (signal) => {
    try {
      process.kill(-child.pid, signal);
    } catch {
      // もう終わっている
    }
    process.exit(1);
  };
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => stop(signal));
  child.stdin.on('error', () => {
    // hook が入力を読まずに終わっても失敗にしない
  });
  child.stdin.end(inputForChild(input, raw, cwd));
  child.on('error', (error) => {
    writeError(say`repo-hooks could not start the hook: ${error?.message ?? error}`);
    process.exit(1);
  });
  // 孫プロセスが出力を握ったまま残っても、子が終わった時点で終える（その出力の扱いは Claude Code に任せる）。
  child.on('exit', (code) => process.exit(code ?? 1));
}

// symlink 越しに起動されても main を動かす。
if (process.argv[1] && realpathOrNull(resolve(process.argv[1])) === realpathOrNull(fileURLToPath(import.meta.url))) await main().catch(handleCrashes(1));
