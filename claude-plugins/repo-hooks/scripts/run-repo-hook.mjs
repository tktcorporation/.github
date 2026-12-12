#!/usr/bin/env node
// プラグインの hook 1 つ分として、対象のリポジトリの同じ hook をそのリポジトリの中で動かす。
//
// hooks/hooks.json は配布元（このリポジトリ）の .claude/settings.json の hooks から generate-hooks.mjs が作り、
// 各 hook をこのスクリプト経由にしている。matcher・if・onFailure・timeout・async・結果のまとめ方は
// Claude Code 自身がプラグインの hook として処理するので、ここでは次のことだけをする。
//
// 1. 入力からリポジトリを決める（lib.mjs の resolveRepoRoots）。
// 2. そのリポジトリ自身の設定が同じ hook を持つときだけ、リポジトリを CLAUDE_PROJECT_DIR にして実行する。
// 3. stdin をそのまま渡し、stdout・stderr・終了コードをそのまま返す。
//
// 使い方: node run-repo-hook.mjs <matcher> <onFailure> <if> <command>
//   matcher・onFailure・if は配布元の hook の値（無ければ空文字）。リポジトリ側の hook と同じものかを比べる。
//   onFailure が block の hook を動かせなかったときは、exit 1 で失敗として返し、止めるかどうかは
//   Claude Code に任せる（イベントごとの扱い、Stop や async で効かないことも含めて Claude Code が決める）。

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readdirSync, realpathSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { declaresHandler, isInside, nativeHooksActive, ownersFrom, resolveRepoRoots, untrustedReason } from './lib.mjs';

/**
 * 入力と引数から、何をするかを決める。実行はしない。
 * 返り値は { run: { root, cwd } } か { skip: 理由, block: 止めるか } か { nothing: 理由 }。
 */
export function decide({ input, matcher, onFailure, condition = '', command, env = process.env }) {
  const event = input?.hook_event_name;
  const errors = [];
  const roots = resolveRepoRoots(input, ownersFrom(env), env.HOME, errors).filter((root) => declaresHandler(root, event, matcher, command, errors, { onFailure, if: condition }));
  const block = onFailure === 'block';
  // 名指ししたリポジトリが見つからないときや、設定を読めないリポジトリがあるときは、hook を持つかどうかも
  // 分からない。ほかに hook を持つリポジトリがあっても、対象が 1 つに決まったとは言えない。
  if (errors.length > 0) return { skip: errors.join('; '), block };
  if (roots.length === 0) return { nothing: 'no repository declares this hook' };
  const live = roots.filter((root) => !nativeHooksActive(root, env.CLAUDE_PROJECT_DIR, env));
  if (live.length === 0) return { nothing: 'Claude Code runs this repository hook itself' };
  if (live.length > 1) {
    const names = live.map((root) => basename(root)).join(', ');
    return { skip: `could not tell which repository this is for (${names} have this hook); run it from inside one repository`, block };
  }
  const [root] = live;
  const reason = untrustedReason(root);
  if (reason) return { skip: `${basename(root)}: ${reason}`, block };
  const cwd = typeof input?.cwd === 'string' && isInside(input.cwd, root) ? input.cwd : root;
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

const NOTICE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * 同じ知らせは同じセッションで 1 回だけ出す（1 回のツールの呼び出しで hook の数だけ同じ理由が出ないように、
 * 理由ごとにまとめる）。記録先が無ければ毎回出す。セッションの記録は 7 日で消す。
 */
function firstTimeInSession(text, input, env) {
  const dataDir = env.CLAUDE_PLUGIN_DATA;
  if (!dataDir || typeof input?.session_id !== 'string') return true;
  const notices = join(dataDir, 'notices');
  const session = createHash('sha256').update(input.session_id).digest('hex');
  const dir = join(notices, session);
  const marker = join(dir, createHash('sha256').update(text).digest('hex'));
  try {
    if (existsSync(marker)) return false;
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
      for (const entry of readdirSync(notices)) {
        const old = join(notices, entry);
        if (Date.now() - statSync(old).mtimeMs > NOTICE_TTL_MS) rmSync(old, { recursive: true, force: true });
      }
    }
    writeFileSync(marker, '');
  } catch {
    // 記録できなければ毎回出す
  }
  return true;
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
 * 子へ渡す入力。Claude Code 自身がリポジトリの hooks を動かすときは cwd がリポジトリの中なので、入力の cwd も
 * 実行する作業ディレクトリにそろえる（配布する hook は入力の cwd から作業ツリーを決める）。Bash だけは、コマンドの
 * 中の相対の cd を実際の cwd から解く必要があるので書き換えない。
 */
export function inputForChild(input, raw, cwd) {
  if (input?.tool_name === 'Bash' || input?.cwd === cwd) return raw;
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
    process.stderr.write('usage: run-repo-hook.mjs <matcher> <onFailure> <if> <command>\n');
    process.exit(1);
  }
  const env = process.env;
  const raw = await readStdin();
  let input;
  try {
    input = JSON.parse(raw.toString('utf8'));
  } catch (error) {
    // 失敗として返す。onFailure が block なら Claude Code が止める。
    process.stderr.write(`repo-hooks could not read the hook input: ${error?.message ?? error}\n`);
    process.exit(1);
  }

  const decision = decide({ input, matcher, onFailure, condition, command, env });
  log({ event: input?.hook_event_name, command, ...decision }, env);
  if (decision.nothing) process.exit(0);
  if (decision.skip) {
    if (decision.block) {
      // 失敗したら止める hook を動かせなかったので、失敗として返す。止めるかは onFailure に従って Claude Code が決める。
      process.stderr.write(`repo hook did not run (${command}): ${decision.skip}\n`);
      process.exit(1);
    }
    const text = `repo hooks did not run: ${decision.skip}`;
    if (firstTimeInSession(text, input, env)) process.stdout.write(`${JSON.stringify({ systemMessage: text })}\n`);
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
    process.stderr.write(`repo-hooks could not start the hook: ${error?.message ?? error}\n`);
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
if (process.argv[1] && realpathOrNull(resolve(process.argv[1])) === realpathOrNull(fileURLToPath(import.meta.url))) await main();
