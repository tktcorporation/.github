#!/usr/bin/env node
// プラグインの hook 1 つ分として、対象のリポジトリの同じ hook をそのリポジトリの中で動かす。
//
// hooks/hooks.json は配布元（このリポジトリ）の .claude/settings.json の hooks から generate-hooks.mjs が作り、
// 各 hook をこのスクリプト経由にしている。matcher・if・onFailure・timeout・async・結果のまとめ方は
// Claude Code 自身がプラグインの hook として処理するので、ここでは次のことだけをする。
//
// 1. 入力の cwd かファイルのパスからリポジトリを決める（lib.mjs の resolveRepoRoots）。決まらなければ何もしない
//    （リポジトリの外にいることは outside-repo-notice.mjs が知らせる）。
// 2. そのリポジトリ自身の設定が同じ hook を持つときだけ、リポジトリを CLAUDE_PROJECT_DIR にして実行する。
// 3. stdin をそのまま渡し、stdout・stderr・終了コードをそのまま返す。
//
// 使い方: node run-repo-hook.mjs <matcher> <onFailure> <if> <command>
//   matcher・onFailure・if は配布元の hook の値（無ければ空文字）。リポジトリ側の hook と同じものかを比べる。
//   onFailure が block の hook を動かせなかったときは、exit 1 で失敗として返し、止めるかどうかは
//   Claude Code に任せる（イベントごとの扱い、Stop や async で効かないことも含めて Claude Code が決める）。

import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, realpathSync, statSync, truncateSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  candidateRepoRoots,
  chainOf,
  declaresHandler,
  firstTimeInSession,
  nativeHooksActive,
  ownersFrom,
  resolveRepoRoots,
  unreadableRepoPaths,
  untrustedReason,
} from './lib.mjs';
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
  // 信頼しないコミットの設定は、止める hook を消したり条件を変えたり、設定ごと消して対象から外れたりできる。
  // 止める hook は、設定の有無と中身を読む前に、対象になりうるリポジトリを確かめる。
  const checked = new Set();
  if (block) {
    // git が読めないと対象を決められず、黙って通るか別のリポジトリで動いてしまう。対象を決める前に 1 回だけ確かめる。
    const [unreadable] = unreadableRepoPaths(input);
    if (unreadable) return { skip: say`git could not read the repository at ${unreadable}`, block };
    const candidates = [...new Set([...candidateRepoRoots(input, owners), ...resolveRepoRoots(input, owners)])];
    for (const root of candidates) {
      const reason = untrustedReason(root);
      if (reason) return { skip: say`${basename(root)}: ${reason}`, block };
      checked.add(root);
    }
  }
  const live = resolveRepoRoots(input, owners);
  const roots = live.filter((root) => declaresHandler(root, event, matcher, command, errors, { onFailure, if: condition }));
  // 設定を読めないリポジトリがあるときは、hook を持つかどうかも分からない。
  if (errors.length > 0) return { skip: list(errors, '; '), block };
  if (roots.length === 0) return { nothing: live.length === 0 ? 'no repository to run this hook in' : 'no repository declares this hook' };
  if (roots.length > 1) {
    const names = list(roots.map((root) => basename(root)));
    return { skip: say`could not tell which repository this is for (${names} have this hook); run it from inside one repository`, block };
  }
  const [root] = roots;
  // 止める hook は設定を読む前に確かめ済み。
  const reason = checked.has(root) ? null : untrustedReason(root);
  if (reason) return { skip: say`${basename(root)}: ${reason}`, block };
  // 子は cwd で動き、bun や lint は cwd とその上の設定ファイルを読む。cwd のサブモジュールの並びに root があるときだけ cwd で動かし
  // （root の履歴がサブモジュールのコミットを固定する）、root までの間のリポジトリも owner によらず確かめる。それ以外（root の中に
  // 置いただけの別のクローンなど）は root の最上位で動かす。動かす場所の作業ツリーはすべて確かめたものにする。
  const cwd = typeof input?.cwd === 'string' && chainOf(input.cwd).includes(root) ? input.cwd : root;
  for (const repo of chainOf(cwd)) {
    if (repo === root) break;
    if (checked.has(repo)) continue;
    const between = untrustedReason(repo);
    if (between) return { skip: say`${basename(repo)}: ${between}`, block };
  }
  return { run: { root, cwd } };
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
 * リポジトリを決めたときは、入力の cwd も実行する作業ディレクトリにそろえる（配布する hook は入力の cwd から作業ツリーを決める）。
 */
export function inputForChild(input, raw, cwd) {
  if (input?.cwd === cwd) return raw;
  return Buffer.from(JSON.stringify({ ...input, cwd }));
}

function childEnv(root, env) {
  const next = { ...env, CLAUDE_PROJECT_DIR: root };
  // プラグイン自身の場所はリポジトリの hook に渡さない。
  delete next.CLAUDE_PLUGIN_ROOT;
  delete next.CLAUDE_PLUGIN_DATA;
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

function realpathOrNull(path) {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

// symlink 越しに起動されても main を動かす。
if (process.argv[1] && realpathOrNull(resolve(process.argv[1])) === realpathOrNull(fileURLToPath(import.meta.url))) await main().catch(handleCrashes(1));
