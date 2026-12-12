#!/usr/bin/env node
// リポジトリの .claude/settings.json に書かれた hooks を、プラグインの hook から代わりに実行する。
//
// Claude Code はセッションを始めたディレクトリ（CLAUDE_PROJECT_DIR）の設定だけを読む。プロジェクトの
// クラウドスレッドはリポジトリの外（/home/user）で始まり、リポジトリの .claude/settings.json の hooks が
// 一度も読まれない。プラグインの hooks はクラウドセッションへ同期されて動くので、このスクリプトが
// イベントごとに対象のリポジトリを見つけ、そのリポジトリの hooks を同じ入力で実行して結果をまとめて返す。
//
// 依存を持たない（node の標準ライブラリだけ）。どのリポジトリにも node はあるが bun があるとは限らないため。
// 結果のまとめ方は Claude Code の hooks の仕様（https://code.claude.com/docs/en/hooks）に合わせる。

import { spawn, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { constants, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

/** 中継の対象にする GitHub の owner。自分のリポジトリの hooks だけを実行する。 */
export const DEFAULT_OWNERS = ['tktcorporation'];

/** hooks の timeout を書かないエントリの既定値（Claude Code と同じ）。単位は秒。 */
const DEFAULT_TIMEOUT_SECONDS = { UserPromptSubmit: 30 };
const FALLBACK_TIMEOUT_SECONDS = 600;

/**
 * 子の hook に許す最長の時間。プラグイン側の timeout（hooks.json の 600 秒）より短くしておかないと、
 * 子が終わらないまま外側が先に切れ、onFailure:block の門が「止めない」失敗として扱われる。
 */
export const MAX_ENTRY_TIMEOUT_SECONDS = 570;

/** 子のプロセスが終わった後、後ろで残ったプロセスが出力を持ったままのときに待つ時間（Claude Code と同じ最大 10 秒）。 */
const DRAIN_MS = 10_000;

/** matcher を持つイベントと、照合する入力のフィールド。ここに無いイベントは全エントリを実行する。 */
const MATCH_FIELD = {
  PreToolUse: 'tool_name',
  PostToolUse: 'tool_name',
  PostToolUseFailure: 'tool_name',
  PermissionRequest: 'tool_name',
  PermissionDenied: 'tool_name',
  SessionStart: 'source',
  PreCompact: 'trigger',
  PostCompact: 'trigger',
  Notification: 'notification_type',
  SubagentStart: 'agent_type',
  SubagentStop: 'agent_type',
  StopFailure: 'error',
};

/** `if` を評価するイベント。それ以外のイベントでは `if` を持つ hook は Claude Code でも動かない。 */
const IF_EVENTS = new Set(['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'PermissionRequest', 'PermissionDenied']);

/** 素の stdout を文脈として渡すイベント。 */
const PLAIN_STDOUT_IS_CONTEXT = new Set(['UserPromptSubmit', 'SessionStart']);

/**
 * Claude Code の matcher の解釈。空・`*`・未指定は全件。英数字と `_ - , |` と空白だけなら
 * `|` か `,` で区切った完全一致の一覧。それ以外は先頭・末尾に錨の無い正規表現。
 */
export function matches(matcher, value, event) {
  if (matcher === undefined || matcher === null || matcher === '' || matcher === '*') return true;
  const target = typeof value === 'string' ? value : '';
  // StopFailure は英数字と `_` `|` だけを完全一致の一覧として読む。
  const exact = event === 'StopFailure' ? /^[A-Za-z0-9_|]+$/ : /^[A-Za-z0-9_\-\s,|]+$/;
  if (exact.test(matcher)) {
    return matcher
      .split(event === 'StopFailure' ? /[|]/ : /[|,]/)
      .map((name) => name.trim())
      .filter(Boolean)
      .includes(target);
  }
  try {
    return new RegExp(matcher).test(target);
  } catch {
    return false;
  }
}

function git(dir, args) {
  const result = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
  return result.status === 0 ? result.stdout.trim() : null;
}

function existingDirectory(path) {
  let current = path;
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
  try {
    return statSync(current).isDirectory() ? current : dirname(current);
  } catch {
    return null;
  }
}

function toplevelOf(path) {
  if (typeof path !== 'string' || !isAbsolute(path)) return null;
  const dir = existingDirectory(path);
  return dir ? git(dir, ['rev-parse', '--show-toplevel']) : null;
}

/**
 * 設定を持ち、許可した owner のリポジトリまで、サブモジュールから親へたどる。たどり着かなければ null。
 * 設定を持つサードパーティのサブモジュールは飛ばし、その親の hooks を使う。
 */
function settingsRootFrom(toplevel, owners) {
  let current = toplevel;
  for (let depth = 0; current && depth < 10; depth += 1) {
    if (hasRepoSettings(current) && isAllowedRepo(current, owners)) return current;
    current = git(current, ['rev-parse', '--show-superproject-working-tree']);
  }
  return null;
}

function hasRepoSettings(root) {
  return ['settings.json', 'settings.local.json'].some((name) => existsSync(join(root, '.claude', name)));
}

/** シェルの 1 語（引用符つきも可）。 */
const WORD = String.raw`(?:"([^"]+)"|'([^']+)'|([^\s;&|()]+))`;
/** コマンドの先頭に付く、行き先を変えない語（サブシェルの括弧・環境変数の代入・よく使うラッパー）。 */
const PREFIX = String.raw`^\s*(?:\(\s*)*(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*(?:(?:env|command|exec|nice|nohup|timeout\s+(?:-\S+\s+)*\S+)\s+(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*)*`;
const LEADING_CD = new RegExp(String.raw`${PREFIX}cd\s+${WORD}`);
const GIT_DASH_C = new RegExp(String.raw`${PREFIX}git\s+-C\s+${WORD}`);
/** コマンドのどこかにある cd・git -C。cwd から対象が決まらないときだけ使う。 */
const ANY_TARGET = new RegExp(String.raw`(?:^|[\s;&|(])(?:cd|git\s+-C)\s+${WORD}`, 'g');

/**
 * コマンド中のパスを絶対パスにする。`~` と `$HOME` を展開し、相対パスは cwd から解決する。
 * それ以外の変数や置換を含むものは決められないので null。
 */
function shellPath(match, cwd, home) {
  if (!match) return null;
  const [, doubleQuoted, singleQuoted, bare] = match;
  let path = singleQuoted ?? doubleQuoted ?? bare;
  if (singleQuoted === undefined && home) {
    path = path.replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/, home);
  }
  if (singleQuoted === undefined && /[$`]/.test(path)) return null;
  if (isAbsolute(path)) return path;
  return typeof cwd === 'string' && isAbsolute(cwd) ? resolve(cwd, path) : null;
}

/**
 * イベントの対象になるリポジトリの最上位ディレクトリを決める。ツールが触るパス、Bash の先頭の cd・git -C の行き先、
 * 入力の cwd の順に見て、最初に設定を持つ許可した owner の git リポジトリに当たったものを使う。設定の無いリポジトリや
 * 許可していないリポジトリへ cd しても、セッションの cwd のリポジトリの hooks は動く（Claude Code もセッションを
 * 始めたディレクトリの設定で動く）。先頭以外の cd・git -C は見ない（無害な git -C を前に付けてゲートを外せないように）。
 * どれも git リポジトリでなければ、cwd の直下で設定を持ち許可した owner の git リポジトリがちょうど 1 つならそれを使う
 * （スレッドは /home/user で始まり、リポジトリはその直下に置かれるため）。
 */
export function resolveRepoRoot(input, owners = DEFAULT_OWNERS, home = process.env.HOME) {
  const toolInput = input && typeof input.tool_input === 'object' && input.tool_input ? input.tool_input : {};
  const command = typeof toolInput.command === 'string' ? toolInput.command : '';
  const candidates = [
    toolInput.file_path,
    toolInput.notebook_path,
    toolInput.path,
    shellPath(LEADING_CD.exec(command), input?.cwd, home),
    shellPath(GIT_DASH_C.exec(command), input?.cwd, home),
    input?.cwd,
  ];
  for (const candidate of candidates) {
    const root = toplevelOf(candidate);
    // サブモジュールが設定を持たなければ、設定を持つ親のリポジトリの hooks を使う。
    const settingsRoot = root ? settingsRootFrom(root, owners) : null;
    if (settingsRoot) return settingsRoot;
  }
  const cwd = input?.cwd;
  if (typeof cwd !== 'string' || !isAbsolute(cwd) || !existsSync(cwd)) return null;
  let children;
  try {
    children = readdirSync(cwd, { withFileTypes: true });
  } catch {
    return null;
  }
  const repos = children
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .map((entry) => join(cwd, entry.name))
    .filter((dir) => existsSync(join(dir, '.git')) && hasRepoSettings(dir) && isAllowedRepo(dir, owners));
  if (repos.length === 1) return git(repos[0], ['rev-parse', '--show-toplevel']) ?? repos[0];
  // 決まらなければ、コマンドの途中の cd・git -C の行き先から探す（何も動かないよりは、名指しされたリポジトリの hooks を動かす）。
  for (const match of command.matchAll(ANY_TARGET)) {
    const root = toplevelOf(shellPath(match, cwd, home));
    const settingsRoot = root ? settingsRootFrom(root, owners) : null;
    if (settingsRoot) return settingsRoot;
  }
  return null;
}

/**
 * リモートの URL から GitHub の owner を取り出す。github.com か、クラウド環境の git の中継
 * （localhost の `/git/<owner>/<repo>`）だけを認め、それ以外は null。
 */
export function ownerOfRemote(url) {
  if (typeof url !== 'string') return null;
  const scp = /^[\w.-]+@github\.com:([^/]+)\/[^/]+$/.exec(url.trim());
  if (scp) return scp[1];
  let parsed;
  try {
    parsed = new URL(url.trim());
  } catch {
    return null;
  }
  const segments = parsed.pathname.split('/').filter(Boolean);
  if (parsed.hostname.toLowerCase() === 'github.com') return segments.length >= 2 ? segments[0] : null;
  if (['127.0.0.1', 'localhost'].includes(parsed.hostname) && segments[0] === 'git' && segments.length >= 3) {
    return segments[1];
  }
  return null;
}

/** リポジトリの origin が許可した owner のものか。手元の git の設定だけで判定する。 */
export function isAllowedRepo(root, owners = DEFAULT_OWNERS) {
  const owner = ownerOfRemote(git(root, ['remote', 'get-url', 'origin']));
  return Boolean(owner) && owners.some((allowed) => allowed.toLowerCase() === owner.toLowerCase());
}

function realpathOrNull(path) {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

/**
 * Claude Code が同じリポジトリの hooks を既に自分で読んでいるか。セッションを始めたディレクトリが
 * このリポジトリ（かその worktree の本体）で、そこに設定があれば、hooks は Claude Code 自身が
 * 実行しているので中継すると二重になる。
 */
export function nativeHooksActive(root, projectDir) {
  if (!projectDir) return false;
  const project = realpathOrNull(projectDir);
  const repo = realpathOrNull(root);
  if (!project || !repo || !hasRepoSettings(project)) return false;
  if (project === repo) return true;
  const projectCommon = git(project, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const repoCommon = git(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  return Boolean(projectCommon && repoCommon && realpathOrNull(projectCommon) === realpathOrNull(repoCommon));
}

/** settings.json と settings.local.json の hooks を合わせる。disableAllHooks は local が優先する。 */
export function readHooks(root, errors = []) {
  const merged = {};
  let disabled = false;
  for (const name of ['settings.json', 'settings.local.json']) {
    const file = join(root, '.claude', name);
    if (!existsSync(file)) continue;
    let settings;
    try {
      settings = JSON.parse(readFileSync(file, 'utf8'));
    } catch (error) {
      errors.push(`repo-hooks could not read ${file}, so none of its hooks ran: ${error?.message ?? error}`);
      continue;
    }
    if (typeof settings?.disableAllHooks === 'boolean') disabled = settings.disableAllHooks;
    for (const [event, groups] of Object.entries(settings?.hooks ?? {})) {
      if (Array.isArray(groups)) merged[event] = [...(merged[event] ?? []), ...groups];
    }
  }
  return disabled ? {} : merged;
}

/** Monitor のコマンドに Bash の matcher だけで当たった hook の印。 */
export const AS_BASH = Symbol('asBash');

/** Bash の matcher の hook に渡す、Monitor のコマンドを Bash の呼び出しにした入力。 */
export function asBashInput(input) {
  return { ...input, tool_name: 'Bash', tool_input: { command: input?.tool_input?.command } };
}

/**
 * イベントに当てはまる command hook を、実行するものと飛ばすもの（理由つき）に分ける。
 * `if` は権限ルールの書式で、ここでは評価しない。黙って全件で動かすと Claude Code と違う時に止めるので飛ばす。
 */
export function selectEntries(hooks, input) {
  const event = input?.hook_event_name;
  const groups = hooks?.[event];
  const run = [];
  const skipped = [];
  if (!Array.isArray(groups)) return { run, skipped };
  const field = MATCH_FIELD[event];
  const value = field ? input?.[field] : undefined;
  // Bash の matcher は PreToolUse と PermissionRequest で Monitor のコマンドにも効く。
  const alsoBash = value === 'Monitor' && (event === 'PreToolUse' || event === 'PermissionRequest');
  const seen = new Set();
  const entries = groups
    .flatMap((group) => {
      if (!field || matches(group?.matcher, value, event)) return Array.isArray(group?.hooks) ? group.hooks : [];
      // Bash の matcher だけで当たった hook は、Bash の呼び出しとして受け取り、allow と updatedInput は効かない。
      if (alsoBash && matches(group?.matcher, 'Bash', event)) {
        return (Array.isArray(group?.hooks) ? group.hooks : []).map((entry) => ({ ...entry, [AS_BASH]: true }));
      }
      return [];
    })
    .filter((entry) => {
      if (entry?.type === 'command' && typeof entry.command === 'string') return true;
      if (entry && typeof entry.type === 'string') skipped.push({ entry: { command: `(${entry.type} hook)` }, why: `${entry.type} hooks are not supported by repo-hooks` });
      return false;
    })
    .filter((entry) => {
      // settings.json と settings.local.json に同じ hook があっても 1 回だけ動かす（Claude Code と同じ）。
      const key = JSON.stringify([entry.command, entry.args ?? null, entry.shell ?? null, entry[AS_BASH] === true]);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  for (const entry of entries) {
    if (entry.if !== undefined) {
      if (IF_EVENTS.has(event)) skipped.push({ entry, why: '`if` is not supported by repo-hooks' });
    } else if (entry.shell !== undefined && entry.shell !== 'bash' && !Array.isArray(entry.args)) {
      skipped.push({ entry, why: `shell "${entry.shell}" is not supported by repo-hooks` });
    } else {
      run.push(entry);
    }
  }
  return { run, skipped };
}

function timeoutSeconds(entry, event) {
  const given = Number(entry.timeout) > 0 ? Number(entry.timeout) : (DEFAULT_TIMEOUT_SECONDS[event] ?? FALLBACK_TIMEOUT_SECONDS);
  return Math.min(given, MAX_ENTRY_TIMEOUT_SECONDS);
}

/** 起動中の子のプロセスグループ。bridge が止められたときにまとめて止める。 */
const liveGroups = new Set();

function childEnv(root) {
  const env = { ...process.env, CLAUDE_PROJECT_DIR: root };
  // プラグイン自身の場所はリポジトリの hook に渡さない。
  delete env.CLAUDE_PLUGIN_ROOT;
  delete env.CLAUDE_PLUGIN_DATA;
  return env;
}

/** 実行形式では Claude Code がプレースホルダーを置き換えるので、同じことをする。 */
function expand(text, root) {
  return String(text).replaceAll('${CLAUDE_PROJECT_DIR}', root);
}

function spawnEntry(entry, root, cwd, stdio) {
  // Claude Code と同じく、hook はカレントディレクトリで動かす（リポジトリの外なら最上位で）。
  const options = { cwd, env: childEnv(root), stdio, detached: true };
  // 実行形式（args あり）はシェルを通さない。Claude Code は Linux では shell 形式を sh で動かす。
  return Array.isArray(entry.args)
    ? spawn(expand(entry.command, root), entry.args.map((arg) => expand(arg, root)), options)
    : spawn('sh', ['-c', entry.command], options);
}

/**
 * async の hook は待たずに起動だけする。出力は使わない（Claude Code は次のターンで Claude に渡すが、
 * 中継はその時には終わっている）。入力はファイルから読ませ、書き込み待ちで中継が残らないようにする。
 */
function startInBackground(entry, root, cwd, stdin) {
  let dir;
  let fd;
  try {
    dir = mkdtempSync(join(tmpdir(), 'repo-hooks-input-'));
    const file = join(dir, 'input.json');
    writeFileSync(file, stdin);
    fd = openSync(file, 'r');
    const child = spawnEntry(entry, root, cwd, [fd, 'ignore', 'ignore']);
    child.on('error', () => {});
    child.unref();
  } catch {
    // 起動できなくても判断は変えない
  } finally {
    if (fd !== undefined) closeSync(fd);
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}

function runEntry(entry, root, cwd, stdin, event) {
  const timeoutMs = timeoutSeconds(entry, event) * 1000;
  return new Promise((done) => {
    let child;
    try {
      child = spawnEntry(entry, root, cwd, ['pipe', 'pipe', 'pipe']);
    } catch (error) {
      done({ entry, code: null, stdout: '', stderr: String(error?.message ?? error), timedOut: false });
      return;
    }
    if (child.pid) liveGroups.add(child.pid);
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let exitCode = null;
    let exitSignal = null;
    let quiet = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      liveGroups.delete(child.pid);
      clearTimeout(timer);
      clearTimeout(drainTimer);
      child.stdout.destroy();
      child.stderr.destroy();
      done({ entry, code: exitCode, signal: exitSignal, stdout, stderr, timedOut, quiet });
    };
    let drainTimer;
    // 子が起こした孫プロセスまで止めるため、プロセスグループごと終わらせる。
    const timer = setTimeout(() => {
      // 子が終わって出力の残りを待っている間なら、timeout ではなく終わった結果として扱う。
      if (exitCode !== null || exitSignal !== null) {
        quiet = true;
        finish();
        return;
      }
      timedOut = true;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
      finish();
    }, timeoutMs);
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('error', (error) => {
      stderr += String(error?.message ?? error);
      finish();
    });
    child.on('exit', (code, signal) => {
      exitCode = code;
      exitSignal = signal;
      // 孫が出力を持ったまま残ると close が来ないので、少し待って打ち切る（扱いは mergeResults の quiet）。
      drainTimer = setTimeout(() => {
        quiet = true;
        finish();
      }, DRAIN_MS);
    });
    child.on('close', finish);
    child.stdin.on('error', () => {});
    child.stdin.end(stdin);
  });
}

/** 出力の項目。複数行の JSON のどれかがこれを持てば、Claude Code は出力を parse 失敗として扱う。 */
const OUTPUT_FIELDS = ['continue', 'stopReason', 'suppressOutput', 'systemMessage', 'decision', 'reason', 'hookSpecificOutput', 'terminalSequence'];

/**
 * Claude Code と同じく、`{` で始まり `}` で終わるものだけを JSON として読む。
 * 各行がそれぞれ JSON の複数行は、出力の項目を持つ行が無ければ素の文字列、あれば parse 失敗にする。
 */
export function classifyStdout(text) {
  const trimmed = text.trim();
  if (!trimmed) return { kind: 'empty' };
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return { kind: 'plain', text: trimmed };
  const lines = trimmed.split('\n').filter((line) => line.trim());
  if (lines.length > 1) {
    const parsed = lines.map((line) => {
      try {
        return { ok: true, value: JSON.parse(line) };
      } catch {
        return { ok: false };
      }
    });
    if (parsed.every((line) => line.ok)) {
      const setsField = parsed.some(({ value }) => value && typeof value === 'object' && !Array.isArray(value) && OUTPUT_FIELDS.some((key) => key in value));
      return setsField ? { kind: 'invalid' } : { kind: 'plain', text: trimmed };
    }
  }
  try {
    const value = JSON.parse(trimmed);
    if (value && typeof value === 'object' && !Array.isArray(value)) return { kind: 'json', value };
  } catch {
    // 下で parse 失敗として扱う
  }
  return { kind: 'invalid' };
}

const PERMISSION_RANK = { deny: 4, defer: 3, ask: 2, allow: 1 };
const LEGACY_PRE_TOOL_DECISION = { block: 'deny', approve: 'allow' };

/** 出力を握ったままの孫を残した hook の出力を信用せず止めるイベント。 */
const QUIET_BLOCKS = new Set(['PreToolUse', 'PermissionRequest']);

/** onFailure:"block" が効かないイベント（Claude Code の仕様。止まれなくなるだけなので）。 */
const ON_FAILURE_IGNORED = new Set(['Stop', 'SubagentStop']);

/** exit 2 が判断として読まれないイベント。PermissionRequest は stderr を利用者に見せ、ほかは捨てる。 */
const EXIT2_NOT_A_DECISION = new Set(['PermissionRequest', 'PermissionDenied', 'Notification', 'StopFailure']);

/** スクリプトが無いときの exit 2 を、止める理由ではなくエラーとして扱うイベント（Claude Code と同じ）。 */
const MISSING_SCRIPT_IS_ERROR = new Set(['Stop', 'SubagentStop']);
const MISSING_SCRIPT = /no such file|can't open|cannot open/i;

/** hookSpecificOutput の項目のうち、型が決まっているもの。違う型の値は捨てる（ほかの hook の判断を巻き込まないため）。 */
const FIELD_TYPES = {
  updatedInput: 'object',
  // MCP のツールの出力は文字列か content block の配列でもよい（Claude Code の hooks の仕様）。
  updatedToolOutput: 'output',
  updatedMCPToolOutput: 'output',
  updatedPermissions: 'array',
  terminalSequence: 'string',
};

function hasType(value, type) {
  if (type === 'output') return typeof value === 'string' || (value !== null && typeof value === 'object');
  if (type === 'array') return Array.isArray(value);
  if (type === 'object') return value !== null && typeof value === 'object' && !Array.isArray(value);
  return typeof value === type;
}

/**
 * 止めるときに JSON で返すイベント。exit 2 で返すと、別の子が出した JSON の理由だけが使われて
 * exit 2 の stderr が消えたり、プラグインの UserPromptSubmit で「スクリプトが無い」扱いに格下げされたり
 * するため、止める理由をすべて JSON の reason に入れて exit 0 で返す。
 */
const BLOCK_WITH_DECISION = new Set(['UserPromptSubmit', 'Stop', 'SubagentStop', 'PostToolUse', 'PostToolUseFailure', 'PostToolBatch']);

/** 出力の最上位の項目のうち、型が決まっているもの。 */
const TOP_FIELD_TYPES = {
  continue: 'boolean',
  suppressOutput: 'boolean',
  stopReason: 'string',
  systemMessage: 'string',
  decision: 'string',
  reason: 'string',
  terminalSequence: 'string',
  hookSpecificOutput: 'object',
};

/** hookSpecificOutput の項目のうち、上のほかに型が決まっているもの。 */
const HSO_FIELD_TYPES = { ...FIELD_TYPES, additionalContext: 'string', permissionDecision: 'string', permissionDecisionReason: 'string', decision: 'object' };

/**
 * Claude Code は出力の型が合わないと出力全体を捨てて失敗として扱う（onFailure:"block" なら止める）。
 * 同じく扱うため、既知の項目の型と hookEventName の食い違いを見つけたら、その内容を返す。
 */
function schemaProblem(json, event) {
  for (const [key, type] of Object.entries(TOP_FIELD_TYPES)) {
    if (json[key] !== undefined && !hasType(json[key], type)) return `${key} is not ${type === 'object' ? 'an object' : `a ${type}`}`;
  }
  const hso = json.hookSpecificOutput;
  if (!hso) return null;
  // hookEventName は hookSpecificOutput に必須（Claude Code の hooks の仕様）。
  if (hso.hookEventName !== event) return `hookEventName ${hso.hookEventName ?? '(missing)'} on ${event}`;
  for (const [key, type] of Object.entries(HSO_FIELD_TYPES)) {
    // null を受け付けるかは確かめていないので、失敗にせず下でその項目だけを捨てる。
    if (hso[key] !== undefined && hso[key] !== null && !hasType(hso[key], type)) return `${key} has the wrong type`;
  }
  return null;
}

/** JSON の出力が止める判断（block・deny）を持つか。 */
function makesBlockingDecision(json) {
  const hso = json.hookSpecificOutput;
  return (
    json.decision === 'block' ||
    (hso && typeof hso === 'object' && (hso.permissionDecision === 'deny' || (hso.decision && typeof hso.decision === 'object' && hso.decision.behavior === 'deny')))
  );
}

function shortLabel(entry) {
  const text = Array.isArray(entry.args) ? [entry.command, ...entry.args].join(' ') : entry.command;
  return text.length > 200 ? `${text.slice(0, 200)}…` : text;
}

/** 複数の hook が同じキーを返したときの合わせ方。同じ値ならそのまま、真偽値は OR、配列は連結、それ以外の食い違いは捨てる。 */
/**
 * 入力・出力を丸ごと差し替える項目。配列（content block）でも合わせると中身が重複するので合わせない。
 * 食い違ったときは Claude Code と同じく 1 つを使う（設定の順で最後のもの）。差し替えを捨てると、
 * 秘密を伏せる hook があっても元の値が届いてしまうため。
 */
const REPLACEMENT_FIELDS = new Set(['updatedInput', 'updatedToolOutput', 'updatedMCPToolOutput']);

/** 複数の hook の値を連結する文字列の項目と、その上限（Claude Code が 1 回の呼び出しで合計に掛ける上限）。 */
const JOINED_STRING_FIELDS = { classifierContext: { separator: '\n\n', limit: 2000 }, terminalSequence: { separator: '', limit: Infinity } };

/** キーの順に左右されない JSON の文字列。同じ値かどうかの比較に使う。 */
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

function combineValues(values, { union = true } = {}) {
  const distinct = [...new Map(values.map((value) => [canonical(value), value])).values()];
  if (distinct.length === 1) return { ok: true, value: distinct[0] };
  if (!union) return { ok: false };
  if (distinct.every((value) => typeof value === 'boolean')) return { ok: true, value: distinct.includes(true) };
  if (distinct.every(Array.isArray)) return { ok: true, value: [...new Map(distinct.flat().map((v) => [canonical(v), v])).values()] };
  return { ok: false };
}

/**
 * 子の結果を 1 つの hook の結果にまとめる（Claude Code の hooks の仕様に合わせる）。
 * - exit 2 と、onFailure:block の hook の失敗（0・2 以外の exit、timeout、壊れた JSON）は止める。
 *   止め方はイベントごとに Claude Code と同じ効き目になるものを選ぶ（PreToolUse は deny、
 *   PermissionRequest は decision.behavior:"deny"、Stop などは decision:"block"、それ以外は exit 2）。
 * - 0・2 以外の exit でも、正しい JSON を出していればその内容を使う。
 * - 権限は deny > defer > ask > allow の強い方。文脈・理由・メッセージは連結する。
 * - 同じキーを複数の hook が食い違う値で返したときは、どちらの判断がどちらの値を見たのか分からないので捨てて知らせる。
 */
export function mergeResults(event, results, skipped = [], extraNotices = []) {
  const blockMessages = [];
  const notices = [...extraNotices, ...skipped.map(({ entry, why }) => `repo hook skipped (${why}): ${shortLabel(entry)}`)];
  const contexts = [];
  const plainOut = [];
  const output = {};
  const collected = {};
  const permissionDecisions = [];
  let permission = null;
  const permissionReasons = { deny: [], defer: [], ask: [], allow: [] };
  const blockReasons = [];
  const stopReasons = [];

  const addPermission = (value, reason) => {
    if (!PERMISSION_RANK[value]) return;
    if (!permission || PERMISSION_RANK[value] > PERMISSION_RANK[permission]) permission = value;
    if (reason) permissionReasons[value].push(reason);
  };

  for (const result of results) {
    const { entry } = result;
    const label = shortLabel(entry);
    // 出力を握ったままの孫を残した hook。Claude Code は PreToolUse で何かを出力していればツールの呼び出しを止める
    // （stdio went quiet）。中継は許可の判断になる PermissionRequest も同じに扱い、ほかのイベントでは読めた分を使う。
    if (result.quiet && !result.timedOut) {
      if (QUIET_BLOCKS.has(event) && result.stdout.trim()) {
        blockMessages.push(`repo hook left a background process holding its output (stdio went quiet); refusing to honor its output: ${label}`);
        continue;
      }
      notices.push(`repo hook left a background process holding its output: ${label}`);
    }
    let out = result.timedOut ? { kind: 'empty' } : classifyStdout(result.stdout);
    let schemaError = null;
    if (out.kind === 'json') {
      schemaError = schemaProblem(out.value, event);
      if (schemaError) out = { kind: 'invalid' };
    }
    const blocksOnFailure = entry.onFailure === 'block' && !ON_FAILURE_IGNORED.has(event);
    const failed = result.timedOut || (result.code !== 0 && result.code !== 2) || out.kind === 'invalid';
    const jsonBlocks = out.kind === 'json' && makesBlockingDecision(out.value);
    if (result.code === 2 && !result.timedOut) {
      // JSON が止める判断を持つときは、Claude Code と同じくその理由を使い、stderr は使わない（下の JSON の処理で止める）。
      const message = result.stderr.trim() || `repo hook blocked: ${label}`;
      const missingScript = MISSING_SCRIPT_IS_ERROR.has(event) && !result.stdout.trim() && MISSING_SCRIPT.test(result.stderr);
      if (!jsonBlocks) {
        if (event === 'PermissionRequest' || missingScript) notices.push(message);
        else if (!EXIT2_NOT_A_DECISION.has(event)) blockMessages.push(message);
      }
    } else if (failed && (blocksOnFailure || out.kind !== 'json')) {
      const why = result.timedOut ? 'timed out' : schemaError ? `printed JSON that does not match the schema (${schemaError})` : out.kind === 'invalid' ? 'printed invalid JSON' : result.signal ? `was killed by ${result.signal}` : `exited with ${result.code}`;
      const detail = `repo hook ${why}: ${label}${result.stderr.trim() ? `\n${result.stderr.trim().slice(0, 2000)}` : ''}`;
      if (blocksOnFailure) blockMessages.push(detail);
      else notices.push(detail);
      continue;
    }
    if (out.kind === 'plain') {
      if (result.code === 2) continue;
      if (PLAIN_STDOUT_IS_CONTEXT.has(event)) contexts.push(out.text);
      else if (event === 'PreCompact') plainOut.push(out.text);
      continue;
    }
    if (out.kind !== 'json') continue;
    const json = out.value;
    if (json.continue === false) {
      output.continue = false;
      if (json.stopReason) stopReasons.push(json.stopReason);
    }
    if (json.suppressOutput === true) output.suppressOutput = true;
    if (typeof json.systemMessage === 'string' && json.systemMessage) notices.push(json.systemMessage);
    if (json.terminalSequence !== undefined) (collected.terminalSequence ??= []).push(json.terminalSequence);
    // Bash の matcher だけで Monitor に当たった hook の allow と updatedInput は、Claude Code でも効かない。
    const asBash = entry[AS_BASH] === true;
    if (event === 'PreToolUse' && LEGACY_PRE_TOOL_DECISION[json.decision]) {
      if (!(asBash && LEGACY_PRE_TOOL_DECISION[json.decision] === 'allow')) addPermission(LEGACY_PRE_TOOL_DECISION[json.decision], json.reason);
    } else if (json.decision === 'block') {
      blockReasons.push(json.reason ?? '');
    }
    const hso = json.hookSpecificOutput;
    if (!hso || typeof hso !== 'object') continue;
    for (const [key, value] of Object.entries(hso)) {
      if (key === 'hookEventName' || key === 'permissionDecisionReason' || (HSO_FIELD_TYPES[key] && value === null)) continue;
      if (key === 'additionalContext') {
        if (typeof value === 'string' && value) contexts.push(value);
      } else if (key === 'permissionDecision') {
        if (!(asBash && value === 'allow')) addPermission(value, hso.permissionDecisionReason);
      } else if (key === 'decision' && value && typeof value === 'object') {
        if (!(asBash && value.behavior !== 'deny')) permissionDecisions.push(value);
      } else if (asBash && key === 'updatedInput') {
        continue;
      } else {
        (collected[`hso:${key}`] ??= []).push(value);
      }
    }
  }

  const specific = {};
  for (const [name, values] of Object.entries(collected)) {
    const key = name.replace(/^hso:/, '');
    const replacement = name.startsWith('hso:') && REPLACEMENT_FIELDS.has(key);
    const joined = JOINED_STRING_FIELDS[key];
    let combined = combineValues(values, { union: !replacement });
    if (!combined.ok && joined && values.every((value) => typeof value === 'string')) {
      const distinct = [...new Set(values)];
      combined = { ok: true, value: distinct.join(joined.separator).slice(0, joined.limit) };
    }
    if (!combined.ok && replacement) {
      notices.push(`repo hooks: ${values.length} hooks returned different ${key}; repo-hooks used the last one in settings order`);
      combined = { ok: true, value: values[values.length - 1] };
      // どの書き換えを使ったかを利用者が確かめられるよう、入力の書き換えが食い違ったら許可を確認に上げる。
      if (key === 'updatedInput' && (!permission || permission === 'allow')) permission = 'ask';
    }
    if (!combined.ok) {
      notices.push(`repo hooks: ${values.length} hooks returned different ${key}; repo-hooks used none of them`);
    } else if (name.startsWith('hso:')) {
      specific[key] = combined.value;
    } else {
      output[key] = combined.value;
    }
  }
  const denies = permissionDecisions.filter((d) => d.behavior === 'deny');
  if (blockMessages.length > 0 && event === 'PermissionRequest') denies.unshift({ behavior: 'deny', message: blockMessages.join('\n\n') });
  if (denies.length > 0) {
    // PermissionRequest: 拒否が 1 つでもあれば拒否。理由はすべて残し、interrupt はどれかが求めれば付ける。
    const message = denies.map((d) => d.message).filter(Boolean).join('\n\n');
    specific.decision = { behavior: 'deny', ...(message ? { message } : {}), ...(denies.some((d) => d.interrupt === true) ? { interrupt: true } : {}) };
  } else if (permissionDecisions.length > 0) {
    const combined = combineValues(permissionDecisions);
    if (combined.ok) specific.decision = combined.value;
    // 許可どうしが食い違うときは、どの hook も認めていない形で許可しないよう、判断を返さず確認を出させる。
    else notices.push('repo hooks: several hooks allowed the request with different changes; repo-hooks left the decision to you');
  }

  if (blockMessages.length > 0) {
    if (event === 'PreToolUse') {
      permission = 'deny';
      permissionReasons.deny.unshift(...blockMessages);
    } else if (event === 'PermissionRequest') {
      // 上で拒否に含めた
    } else if (BLOCK_WITH_DECISION.has(event)) {
      blockReasons.unshift(...blockMessages);
    }
  }
  if (blockReasons.length > 0) {
    output.decision = 'block';
    output.reason = blockReasons.filter(Boolean).join('\n\n');
  }
  if (stopReasons.length > 0) output.stopReason = stopReasons.join('\n\n');
  if (notices.length > 0) output.systemMessage = notices.join('\n\n');
  if (permission) {
    specific.permissionDecision = permission;
    const reasons = permissionReasons[permission];
    if (reasons.length > 0) specific.permissionDecisionReason = reasons.join('\n\n');
  }
  if (contexts.length > 0) specific.additionalContext = contexts.join('\n\n');
  if (Object.keys(specific).length > 0) output.hookSpecificOutput = { hookEventName: event, ...specific };

  // PreCompact の素の stdout は要約への指示になる。Claude Code は PreCompact の systemMessage・continue を捨てるので、
  // 止める判断が無ければ指示の方を返す。
  const preferPlain = event === 'PreCompact' && plainOut.length > 0 && output.decision !== 'block';
  const hasJson = Object.keys(output).length > 0 && !preferPlain;
  const stdout = hasJson ? JSON.stringify(output) : plainOut.join('\n\n');
  const blockedByJson = event === 'PreToolUse' || event === 'PermissionRequest' || BLOCK_WITH_DECISION.has(event);
  if (blockMessages.length > 0 && !blockedByJson) {
    return { exitCode: 2, stdout, stderr: blockMessages.join('\n\n') };
  }
  return { exitCode: 0, stdout, stderr: '' };
}

function log(record, env = process.env) {
  const dataDir = env.CLAUDE_PLUGIN_DATA;
  if (!dataDir || !existsSync(dataDir)) return;
  const file = join(dataDir, 'bridge.log');
  try {
    if (existsSync(file) && statSync(file).size > 256 * 1024) truncateSync(file, 0);
    appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), ...record })}\n`);
  } catch {
    // 記録できなくても hook の結果は変えない
  }
}

function isInside(path, root) {
  const a = realpathOrNull(path);
  const b = realpathOrNull(root);
  return Boolean(a && b && (a === b || a.startsWith(`${b}${sep}`)));
}

const NOTHING = { exitCode: 0, stdout: '', stderr: '' };

/** 1 回のイベントを処理する。戻り値は { exitCode, stdout, stderr }。 */
export async function bridge(input, env = process.env) {
  const event = input?.hook_event_name;
  const base = { event, tool: input?.tool_name, projectDir: env.CLAUDE_PROJECT_DIR ?? null };
  const owners = env.REPO_HOOKS_BRIDGE_OWNERS
    ? env.REPO_HOOKS_BRIDGE_OWNERS.split(',').map((owner) => owner.trim()).filter(Boolean)
    : DEFAULT_OWNERS;
  const root = resolveRepoRoot(input, owners, env.HOME ?? process.env.HOME);
  if (!root) {
    log({ ...base, result: 'skip:no-repo', cwd: input?.cwd }, env);
    return NOTHING;
  }
  if (!isAllowedRepo(root, owners)) {
    log({ ...base, root, result: 'skip:not-allowed' }, env);
    return NOTHING;
  }
  if (nativeHooksActive(root, env.CLAUDE_PROJECT_DIR)) {
    log({ ...base, root, result: 'skip:native' }, env);
    return NOTHING;
  }
  const readErrors = [];
  const { run, skipped } = selectEntries(readHooks(root, readErrors), input);
  if (run.length === 0 && skipped.length === 0 && readErrors.length === 0) {
    log({ ...base, root, result: 'skip:no-entries' }, env);
    return NOTHING;
  }
  const forwarded = typeof input.cwd === 'string' && isInside(input.cwd, root) ? input : { ...input, cwd: root };
  const cwd = existsSync(forwarded.cwd) ? forwarded.cwd : root;
  const stdin = JSON.stringify(forwarded);
  const bashStdin = JSON.stringify(asBashInput(forwarded));
  const inputFor = (entry) => (entry[AS_BASH] === true ? bashStdin : stdin);
  const waited = [];
  for (const entry of run) {
    if (entry.async === true || entry.asyncRewake === true) startInBackground(entry, root, cwd, inputFor(entry));
    else waited.push(entry);
  }
  const results = await Promise.all(waited.map((entry) => runEntry(entry, root, cwd, inputFor(entry), event)));
  const merged = mergeResults(event, results, skipped, readErrors);
  log({ ...base, root, result: `ran:${run.length}`, skipped: skipped.length, exitCode: merged.exitCode }, env);
  return merged;
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

/** 中継が止められたとき（Claude Code の timeout や中断）に、走らせている子のプロセスグループも止める。 */
function killLiveGroups() {
  for (const pid of liveGroups) {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      // すでに終わっている
    }
  }
  liveGroups.clear();
}

/**
 * 出力を書き切ってから終わるよう、process.exit は呼ばずに exitCode だけ決める。
 * 待たない子（async）のパイプなどでイベントループが残っても、5 秒で打ち切る。
 */
function exitWith(exitCode) {
  process.exitCode = exitCode;
  setTimeout(() => process.exit(exitCode), 5000).unref();
}

async function main() {
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
    process.once(signal, () => {
      killLiveGroups();
      process.exit(128 + constants.signals[signal]);
    });
  }
  let input;
  try {
    input = JSON.parse(await readStdin());
  } catch {
    exitWith(0);
    return;
  }
  let result;
  try {
    result = await bridge(input);
  } catch (error) {
    // 中継自体の不具合で全ツールを止めない。理由だけ利用者に見せる。
    log({ event: input?.hook_event_name, result: 'error', message: String(error?.stack ?? error) });
    process.stdout.write(JSON.stringify({ systemMessage: `repo-hooks bridge failed: ${error?.message ?? error}` }));
    exitWith(0);
    return;
  }
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  exitWith(result.exitCode);
}

// プラグインのディレクトリが symlink でも動くよう、実体のパスで比べる。
const invokedPath = process.argv[1] ? realpathOrNull(resolve(process.argv[1])) : null;
if (invokedPath && import.meta.url === pathToFileURL(invokedPath).href) {
  await main();
}
