#!/usr/bin/env node
// リポジトリの .claude/settings.json に書かれた hooks を、プラグインの hook から代わりに実行する。
//
// Claude Code はセッションを始めたディレクトリ（CLAUDE_PROJECT_DIR）の設定だけを読む。プロジェクトの
// クラウドスレッドはリポジトリの外（/home/user）で始まり、リポジトリの .claude/settings.json の hooks が
// 一度も読まれない。プラグインの hooks はクラウドセッションへ同期されて動くので、このスクリプトが
// イベントごとに対象のリポジトリを見つけ、そのリポジトリの hooks を同じ入力で実行する。
//
// プラグインの hooks.json は各イベントに複数の「枠」を置き、枠ごとにこのスクリプトを引数つきで起動する。
// 各枠はリポジトリの hook を 1 つだけ動かし、その stdout・stderr・終了コードをそのまま Claude Code へ返す。
// 複数の hook の結果のまとめ方・出力の検査・onFailure の扱いは、Claude Code 自身が普段どおりに行う。
//
// 依存を持たない（node の標準ライブラリだけ）。どのリポジトリにも node はあるが bun があるとは限らないため。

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
 * 子の hook に許す最長の時間。枠の timeout（hooks.json の 600 秒）より短くし、外側で切られる前に
 * 子のプロセスグループごと止めて、timeout の失敗として返す。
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
/** コマンドのどこかにある cd・git -C。cwd がリポジトリの外のときだけ使う。 */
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

/** パスを含むリポジトリのうち、設定を持ち許可した owner のもの（サブモジュールなら親をたどる）。 */
function settingsRootOf(path, owners) {
  const root = toplevelOf(path);
  return root ? settingsRootFrom(root, owners) : null;
}

/**
 * イベントの対象になりうるリポジトリの最上位ディレクトリの一覧。どれも設定を持つ許可した owner の git リポジトリ。
 * 入力の cwd がそうしたリポジトリの中なら、それだけを返す（別のリポジトリを触るときも、Claude Code と同じく
 * セッションのディレクトリの設定で動かす）。cwd がリポジトリの外なら、ツールが触るパスと、Bash のコマンドの中の
 * すべての cd・git -C の行き先（相対パス・~・$HOME も解決する）から集める。どれも無ければ、cwd の直下で
 * 設定を持ち許可した owner の git リポジトリがちょうど 1 つならそれを返す（スレッドは /home/user で始まり、
 * リポジトリはその直下に置かれるため）。
 */
export function resolveRepoRoots(input, owners = DEFAULT_OWNERS, home = process.env.HOME) {
  const cwd = input?.cwd;
  const fromCwd = settingsRootOf(cwd, owners);
  if (fromCwd) return [fromCwd];
  const toolInput = input && typeof input.tool_input === 'object' && input.tool_input ? input.tool_input : {};
  const command = typeof toolInput.command === 'string' ? toolInput.command : '';
  const candidates = [
    toolInput.file_path,
    toolInput.notebook_path,
    toolInput.path,
    ...[...command.matchAll(ANY_TARGET)].map((match) => shellPath(match, cwd, home)),
  ];
  const roots = [...new Set(candidates.map((candidate) => settingsRootOf(candidate, owners)).filter(Boolean))];
  if (roots.length > 0) return roots;
  if (typeof cwd !== 'string' || !isAbsolute(cwd) || !existsSync(cwd)) return [];
  let children;
  try {
    children = readdirSync(cwd, { withFileTypes: true });
  } catch {
    return [];
  }
  const repos = children
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .map((entry) => join(cwd, entry.name))
    .filter((dir) => existsSync(join(dir, '.git')) && hasRepoSettings(dir) && isAllowedRepo(dir, owners));
  return repos.length === 1 ? [git(repos[0], ['rev-parse', '--show-toplevel']) ?? repos[0]] : [];
}

/** 対象のリポジトリが 1 つに決まればそれを、決まらなければ null を返す。 */
export function resolveRepoRoot(input, owners = DEFAULT_OWNERS, home = process.env.HOME) {
  const roots = resolveRepoRoots(input, owners, home);
  return roots.length === 1 ? roots[0] : null;
}

/**
 * リモートの URL から GitHub の `owner/repo` を取り出す（小文字、末尾の .git は除く）。github.com か、
 * クラウド環境の git の中継（localhost の `/git/<owner>/<repo>` か `/git/github.com/<owner>/<repo>`）だけを認め、それ以外は null。
 */
export function repoOfRemote(url) {
  if (typeof url !== 'string') return null;
  const tidy = (owner, repo) => (owner && repo ? `${owner}/${repo.replace(/\.git$/, '')}`.toLowerCase() : null);
  // scp の書き方。git は FETCH_HEAD にユーザー名を除いて書く（github.com:owner/repo）。
  const scp = /^(?:[\w.-]+@)?github\.com:([^/]+)\/([^/]+?)\/?$/.exec(url.trim());
  if (scp) return tidy(scp[1], scp[2]);
  let parsed;
  try {
    parsed = new URL(url.trim());
  } catch {
    return null;
  }
  const segments = parsed.pathname.split('/').filter(Boolean);
  if (parsed.hostname.toLowerCase() === 'github.com') return segments.length >= 2 ? tidy(segments[0], segments[1]) : null;
  if (['127.0.0.1', 'localhost'].includes(parsed.hostname) && segments[0] === 'git') {
    const rest = segments[1]?.toLowerCase() === 'github.com' ? segments.slice(2) : segments.slice(1);
    return rest.length >= 2 ? tidy(rest[0], rest[1]) : null;
  }
  return null;
}

/** リモートの URL から GitHub の owner を取り出す。認めない URL なら null。 */
export function ownerOfRemote(url) {
  return repoOfRemote(url)?.split('/')[0] ?? null;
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
  // WebSocket の監視（コマンドが無い）には Bash の matcher は効かない。
  const alsoBash =
    value === 'Monitor' && (event === 'PreToolUse' || event === 'PermissionRequest') && typeof input?.tool_input?.command === 'string';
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
      if (entry && typeof entry.type === 'string') skipped.push({ entry: { ...entry, command: `(${entry.type} hook)` }, why: `${entry.type} hooks are not supported by repo-hooks` });
      return false;
    })
    .filter((entry) => {
      // settings.json と settings.local.json に同じ hook があっても 1 回だけ動かす。動かし方（onFailure・async・timeout）が
      // 違えば別の hook として両方動かす（どちらを残すかを決めると、失敗で止める側を落としうるため）。
      const key = JSON.stringify([
        entry.command,
        entry.args ?? null,
        entry.shell ?? null,
        entry[AS_BASH] === true,
        entry.if ?? null,
        entry.onFailure ?? null,
        entry.async ?? null,
        entry.asyncRewake ?? null,
        entry.timeout ?? null,
      ]);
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

/**
 * イベントごとの枠の数。hooks.json は各イベントに、普通の枠を PLAIN_SLOTS 個、onFailure:"block" の枠を
 * BLOCK_SLOTS 個、残りを受け持つ枠を 1 個置く。1 つのツールの呼び出しに当たるリポジトリの hook がこれより多いと、
 * 溢れた分は動かない（残りの枠が知らせ、PreToolUse・PermissionRequest では止める）。
 */
export const PLAIN_SLOTS = 6;
export const BLOCK_SLOTS = 2;

/** 枠の種類。hooks.json の引数と同じ名前。 */
export const SLOT_KINDS = ['plain', 'block', 'rest'];

/** git に標準入力を渡して実行する。失敗したら null。 */
function gitWithInput(dir, args, input) {
  const result = spawnSync('git', ['-C', dir, ...args], { input, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return result.status === 0 ? result.stdout : null;
}

/** `*` を 1 つまで含む ref の型を正規表現にする。 */
function refPattern(text) {
  const escaped = text.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${escaped.replace('*', '.+')}$`);
}

/** 本体とすべての worktree の FETCH_HEAD のパス。 */
function fetchHeads(root) {
  const common = git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (!common) return [];
  const files = [join(common, 'FETCH_HEAD')];
  try {
    for (const entry of readdirSync(join(common, 'worktrees'), { withFileTypes: true })) {
      if (entry.isDirectory()) files.push(join(common, 'worktrees', entry.name, 'FETCH_HEAD'));
    }
  } catch {
    // worktree が無い
  }
  return files.filter((file) => existsSync(file));
}

/**
 * origin と同じ GitHub リポジトリを指すリモートの名前。clone の URL の書き方（https・ssh・クラウドの中継）が違っても
 * 同じリポジトリなら同じものとして扱う。
 */
function originRemotes(root) {
  const originRepo = repoOfRemote(git(root, ['remote', 'get-url', 'origin']));
  const names = (git(root, ['remote']) ?? '').split('\n').filter(Boolean);
  return {
    originRepo,
    names: names.filter((name) => name === 'origin' || (originRepo && repoOfRemote(git(root, ['remote', 'get-url', name])) === originRepo)),
  };
}

/**
 * リポジトリの外から来たコミットが HEAD にあれば、その理由を返す。無ければ null。
 * origin のブランチに無いコミットのうち、origin のブランチ以外から取り込んだもの（フォークの PR のブランチ）が
 * HEAD にあると、そのコミットの .claude/settings.json の hooks を誰の確認も無く動かすことになるため。
 * origin のブランチとは、origin と同じリポジトリを指すリモートの名前の下の ref と、fetch の refspec が refs/heads/ から
 * 写す先の ref で、GitHub ではリポジトリへ書き込める人しか置けない。refspec が refs/pull/ などから写す先の ref は
 * フォークのコミットを含むので信頼しない。セッションの中で作って未 push のコミットはどこからも取り込んでいないので、動かす。
 */
export function untrustedReason(root) {
  const head = git(root, ['rev-parse', '--verify', '-q', 'HEAD']);
  if (!head) return null;
  const { originRepo, names } = originRemotes(root);
  const branch = git(root, ['symbolic-ref', '-q', '--short', 'HEAD']);
  if (branch) {
    const merge = git(root, ['config', '--get', `branch.${branch}.merge`]);
    if (merge?.startsWith('refs/pull/')) return `the branch ${branch} tracks ${merge}`;
    const remote = git(root, ['config', '--get', `branch.${branch}.remote`]);
    // 追う先は、リモートの名前か URL（gh が対応するリモートを見つけられないと URL を書く）。
    const sameRepo = remote === '.' || names.includes(remote) || (originRepo && repoOfRemote(remote) === originRepo);
    if (remote && !sameRepo) return `the branch ${branch} tracks ${remote}, which is not origin`;
  }
  // 各リモートの fetch の refspec を、写す先の ref の型と、信頼できる写し方か（origin のリポジトリの refs/heads/ から）に分ける。
  const remotes = (git(root, ['remote']) ?? '').split('\n').filter(Boolean);
  const mappings = remotes.flatMap((name) =>
    (git(root, ['config', '--get-all', `remote.${name}.fetch`]) ?? '')
      .split('\n')
      .map((spec) => /^\+?([^:]*):(refs\/[^:]+)$/.exec(spec.trim()))
      .filter(Boolean)
      .map(([, source, destination]) => ({ pattern: refPattern(destination), trusted: names.includes(name) && source.startsWith('refs/heads/') })),
  );
  const refs = (git(root, ['for-each-ref', '--format=%(refname)', 'refs/remotes', 'refs/pull']) ?? '').split('\n').filter(Boolean);
  // origin と同じリポジトリのリモートの名前の下の ref は、信頼できない写し方（refs/pull/*/head を
  // refs/remotes/origin/pr/* へ写すなど）が設定に無ければ信頼する。1 ブランチだけを写す clone で
  // `git fetch origin <branch>:refs/remotes/origin/<branch>` と取り込んだブランチも、refspec に無いが信頼する。
  const underOrigin = (ref) => names.some((name) => ref.startsWith(`refs/remotes/${name}/`));
  const trusted = refs.filter((ref) => {
    const hits = mappings.filter((mapping) => mapping.pattern.test(ref));
    if (hits.some((mapping) => !mapping.trusted)) return false;
    return hits.length > 0 || underOrigin(ref);
  });
  const outside = refs.filter((ref) => !trusted.includes(ref));
  // FETCH_HEAD は refspec を通さずに取り込んだ先頭も持つ。origin のブランチとタグだけを信頼する。
  // worktree ごとに別の FETCH_HEAD があり、本体で取り込んだものから worktree を作れるので、すべての worktree の分を読む。
  for (const fetchHead of fetchHeads(root)) {
    for (const line of readFileSync(fetchHead, 'utf8').split('\n')) {
      const fields = /^([0-9a-f]{40,64})\t[^\t]*\t(.*)$/.exec(line);
      if (!fields) continue;
      const source = /^(?:branch|tag) '[^']*' of (.+)$/.exec(fields[2].trim());
      if (source && originRepo && repoOfRemote(source[1]) === originRepo) trusted.push(fields[1]);
      else outside.push(fields[1]);
    }
  }
  const not = trusted.map((ref) => `^${ref}`).join('\n');
  // 取り込み後に消えたオブジェクトは無いものとして扱う。確かめられないときは動かさない。
  const unpushedList = gitWithInput(root, ['rev-list', '--ignore-missing', '--stdin', head], `${not}\n`);
  if (unpushedList === null) return 'git could not list the commits of HEAD';
  const unpushed = new Set(unpushedList.split('\n').filter(Boolean));
  if (unpushed.size === 0 || outside.length === 0) return null;
  const outsideList = gitWithInput(root, ['rev-list', '--ignore-missing', '--stdin'], `${outside.join('\n')}\n${not}\n`);
  if (outsideList === null) return 'git could not list the fetched commits';
  const fromOutside = outsideList.split('\n').filter(Boolean);
  if (!fromOutside.some((commit) => unpushed.has(commit))) return null;
  const named = outside.slice(0, 3).map((ref) => (ref.startsWith('refs/') ? ref : `${ref.slice(0, 12)} (FETCH_HEAD)`));
  return `HEAD has commits that are not on origin's branches and were fetched from elsewhere (one of ${named.join(', ')}${outside.length > 3 ? ', …' : ''})`;
}

function shortLabel(entry) {
  const text = Array.isArray(entry.args) ? [entry.command, ...entry.args].join(' ') : entry.command;
  return text.length > 200 ? `${text.slice(0, 200)}…` : text;
}

function ownersFrom(env) {
  return env.REPO_HOOKS_BRIDGE_OWNERS ? env.REPO_HOOKS_BRIDGE_OWNERS.split(',').map((owner) => owner.trim()).filter(Boolean) : DEFAULT_OWNERS;
}

/**
 * 1 回のイベントで動かすリポジトリの hook を枠に割り当てる。各枠のプロセスが同じ入力から同じ割り当てを
 * 計算し、自分の枠の分だけを動かす。
 */
export function planEvent(input, env = process.env) {
  const event = input?.hook_event_name;
  const empty = { event, root: null, plain: [], block: [], background: [], notices: [], unrun: [] };
  const owners = ownersFrom(env);
  const roots = resolveRepoRoots(input, owners, env.HOME ?? process.env.HOME);
  if (roots.length === 0) return { ...empty, skip: 'no-repo' };
  // Claude Code 自身が読んでいるリポジトリと、このイベントに当たる hook の無いリポジトリは除く。
  const live = roots
    .filter((root) => !nativeHooksActive(root, env.CLAUDE_PROJECT_DIR))
    .map((root) => {
      const readErrors = [];
      return { root, readErrors, ...selectEntries(readHooks(root, readErrors), input) };
    })
    .filter(({ run, skipped, readErrors }) => run.length > 0 || skipped.length > 0 || readErrors.length > 0);
  if (live.length === 0) {
    const nativeOnly = roots.every((root) => nativeHooksActive(root, env.CLAUDE_PROJECT_DIR));
    return { ...empty, root: roots[0], skip: nativeOnly ? 'native' : 'no-entries' };
  }
  if (live.length > 1) {
    // 1 つのコマンドが hook を持つ複数のリポジトリを触る。枠は 1 つのリポジトリの hook しか動かせないので、
    // どれかを選ぶと残りのゲートが外れる。ツールのイベントでは止め、リポジトリごとに分けて実行してもらう。
    const names = live.map(({ root }) => root).join(', ');
    return {
      ...empty,
      root: live[0].root,
      skip: 'ambiguous',
      unrun: [`this call touches several repositories with hooks (${names}); run it separately in each repository`],
    };
  }
  const [{ root, readErrors, run, skipped }] = live;
  const reason = untrustedReason(root);
  if (reason) {
    // 失敗したら止めるべき hook（onFailure: block）があれば、動かさないことも失敗として扱い、ツールのイベントでは止める。
    // async の hook には onFailure が効かない（Claude Code は止めない）ので除く。
    const gates = [...run, ...skipped.map(({ entry }) => entry)].filter(
      (entry) => entry.onFailure === 'block' && entry.async !== true && entry.asyncRewake !== true,
    );
    return {
      ...empty,
      root,
      skip: 'untrusted',
      notices: [`repo-hooks did not run the hooks of ${root}: ${reason}. Check the hooks before running them yourself.`],
      unrun: gates.map((entry) => `not trusted (${reason}): ${shortLabel(entry)}`),
    };
  }
  // 入力の cwd は書き換えない（hook がコマンドの相対パスを cwd から解決するため）。hook を動かす場所だけ、
  // cwd がリポジトリの外ならリポジトリの最上位にする（相対パスで書かれた hook のコマンドを見つけられるように）。
  const cwd = typeof input.cwd === 'string' && existsSync(input.cwd) && isInside(input.cwd, root) ? input.cwd : root;
  const waited = run.filter((entry) => entry.async !== true && entry.asyncRewake !== true);
  const plain = waited.filter((entry) => entry.onFailure !== 'block');
  const block = waited.filter((entry) => entry.onFailure === 'block');
  return {
    event,
    root,
    cwd,
    stdin: JSON.stringify(input),
    bashStdin: JSON.stringify(asBashInput(input)),
    plain: plain.slice(0, PLAIN_SLOTS),
    block: block.slice(0, BLOCK_SLOTS),
    background: run.filter((entry) => entry.async === true || entry.asyncRewake === true),
    notices: [...readErrors, ...skipped.filter(({ entry }) => entry.onFailure !== 'block').map(({ entry, why }) => `repo hook skipped (${why}): ${shortLabel(entry)}`)],
    // 動かせなかった hook のうち、失敗したら止めるべきもの（枠から溢れた hook と、飛ばした onFailure: block の hook）。
    unrun: [
      ...[...plain.slice(PLAIN_SLOTS), ...block.slice(BLOCK_SLOTS)].map((entry) => `no slot left: ${shortLabel(entry)}`),
      ...skipped
        .filter(({ entry }) => entry.onFailure === 'block' && entry.async !== true && entry.asyncRewake !== true)
        .map(({ entry, why }) => `${why}: ${shortLabel(entry)}`),
    ],
  };
}

/** 起動中の子のプロセスグループ。枠のプロセスが止められたときにまとめて止める。 */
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

/**
 * Bash の matcher だけで Monitor に当たった hook の出力から、許可と入力の差し替えを除く
 * （Claude Code はこの hook の allow と updatedInput を使わない）。JSON でなければそのまま返す。
 */
export function stripAsBashOutput(text) {
  const parsed = classifyStdout(text);
  if (parsed.kind !== 'json') return text;
  // 古い書き方の decision: "approve" も PreToolUse の許可になる。
  if (parsed.value.decision === 'approve') {
    delete parsed.value.decision;
    delete parsed.value.reason;
  }
  const hso = parsed.value.hookSpecificOutput;
  if (hso && typeof hso === 'object') {
    if (hso.permissionDecision === 'allow') {
      delete hso.permissionDecision;
      delete hso.permissionDecisionReason;
    }
    delete hso.updatedInput;
    if (hso.decision && typeof hso.decision === 'object') {
      if (hso.decision.behavior === 'allow') delete hso.decision;
      else delete hso.decision.updatedInput;
    }
  }
  return JSON.stringify(parsed.value);
}

/**
 * 枠に割り当てた 1 つの hook を動かす。stdout・stderr は Claude Code へそのまま流し、終了コードもそのまま返す。
 * 結果のまとめ方・出力の検査・onFailure・後ろに残ったプロセスの扱いは Claude Code 自身が行う。
 * timeout だけはここで測る（枠の timeout は hook ごとに変えられないため）。
 */
export function runSlotEntry(entry, plan) {
  const asBash = entry[AS_BASH] === true;
  const timeoutMs = timeoutSeconds(entry, plan.event) * 1000;
  return new Promise((done) => {
    let child;
    try {
      // Monitor に当たった Bash の hook だけは出力を書き換えるので受け取る。
      child = spawnEntry(entry, plan.root, plan.cwd, ['pipe', asBash ? 'pipe' : 'inherit', 'inherit']);
    } catch (error) {
      process.stderr.write(`repo hook could not start (${error?.message ?? error}): ${shortLabel(entry)}\n`);
      done(1);
      return;
    }
    if (child.pid) liveGroups.add(child.pid);
    let stdout = '';
    let exitCode = null;
    let settled = false;
    let timedOut = false;
    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(drainTimer);
      liveGroups.delete(child.pid);
      if (asBash) {
        child.stdout.destroy();
        // timeout した hook の出力は使わない（Claude Code も捨てる）。
        if (stdout && !timedOut) process.stdout.write(stripAsBashOutput(stdout));
      }
      done(code);
    };
    let drainTimer;
    const timer = setTimeout(() => {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
      timedOut = true;
      const message = `repo hook timed out after ${timeoutMs / 1000}s: ${shortLabel(entry)}`;
      // 子が timeout の前に書いた JSON は Claude Code へ届いている。0・2 以外の終了でも JSON の出力は効くので、
      // JSON でない行を後ろに足し、出力全体を JSON として読まれないようにする（Claude Code は timeout した hook の出力を捨てる）。
      if (!asBash) process.stdout.write(`\n${message}\n`);
      process.stderr.write(`${message}\n`);
      finish(1);
    }, timeoutMs);
    child.stdout?.on('data', (chunk) => (stdout += chunk));
    child.on('error', (error) => {
      process.stderr.write(`repo hook could not start (${error?.message ?? error}): ${shortLabel(entry)}\n`);
      finish(1);
    });
    child.on('exit', (code) => {
      // シグナルで終わった hook は 0・2 以外の失敗として扱う。
      exitCode = code ?? 1;
      if (!asBash) return finish(exitCode);
      // 出力を受け取る hook は、後ろに残ったプロセスが出力を持ったままなら少し待って打ち切る（Claude Code と同じ最大 10 秒）。
      drainTimer = setTimeout(() => finish(exitCode), DRAIN_MS);
    });
    child.on('close', () => exitCode !== null && finish(exitCode));
    child.stdin.on('error', () => {});
    child.stdin.end(asBash ? plan.bashStdin : plan.stdin);
  });
}

/** 同じセッションで同じ知らせを繰り返さない。記録先が無ければ毎回出す。 */
function firstTimeInSession(text, input, env) {
  const dataDir = env.CLAUDE_PLUGIN_DATA;
  if (!dataDir || !existsSync(dataDir) || typeof input?.session_id !== 'string') return true;
  const file = join(dataDir, 'notices.jsonl');
  const key = JSON.stringify([input.session_id, text]);
  try {
    if (existsSync(file) && readFileSync(file, 'utf8').split('\n').includes(key)) return false;
    if (existsSync(file) && statSync(file).size > 256 * 1024) truncateSync(file, 0);
    appendFileSync(file, `${key}\n`);
  } catch {
    // 記録できなくても知らせる
  }
  return true;
}

/**
 * 残りの枠。async の hook を起動し、飛ばした hook・読めない設定・動かせなかった理由を知らせる。
 * 枠から溢れた hook や、飛ばした onFailure: block の hook があれば、ゲートが動かないまま進まないよう
 * PreToolUse・PermissionRequest では止める。ほかのイベントでは知らせるだけにする。
 */
export function restOutput(plan, input, env = process.env) {
  for (const entry of plan.background) startInBackground(entry, plan.root, plan.cwd, entry[AS_BASH] === true ? plan.bashStdin : plan.stdin);
  if (plan.unrun.length > 0) {
    const summary = `repo-hooks could not run ${plan.unrun.length} repo hook(s) on ${plan.event}: ${plan.unrun.join('; ')}`;
    // 止めるときは知らせも理由に含める（止めた後は知らせを出さないため）。
    const reason = [summary, ...plan.notices].join('\n');
    if (plan.event === 'PreToolUse') {
      return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } });
    }
    if (plan.event === 'PermissionRequest') {
      return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny', message: reason } } });
    }
    plan.notices.push(summary);
  }
  const fresh = plan.notices.filter((text) => firstTimeInSession(text, input, env));
  return fresh.length > 0 ? JSON.stringify({ systemMessage: fresh.join('\n') }) : '';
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

const NO_OUTPUT = { exitCode: 0, stdout: '' };

/**
 * 1 つの枠の仕事をする。kind は plain・block・rest、index は同じ種類の枠の何番目か。
 * plain・block の枠は stdout・stderr を子に任せるので、戻り値の stdout は空になる。
 */
export async function runSlot(kind, index, input, env = process.env) {
  const plan = planEvent(input, env);
  const base = { event: plan.event, tool: input?.tool_name, slot: `${kind}${kind === 'rest' ? '' : index}`, root: plan.root };
  if (kind === 'rest') {
    const stdout = restOutput(plan, input, env);
    log({ ...base, result: plan.skip ? `skip:${plan.skip}` : 'rest', background: plan.background.length, unrun: plan.unrun.length }, env);
    return { exitCode: 0, stdout };
  }
  const entry = plan[kind]?.[index];
  if (!entry) return NO_OUTPUT;
  const exitCode = await runSlotEntry(entry, plan);
  log({ ...base, result: 'ran', command: shortLabel(entry), exitCode }, env);
  return { exitCode, stdout: '' };
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

/** 枠のプロセスが止められたとき（Claude Code の timeout や中断）に、走らせている子のプロセスグループも止める。 */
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
 * stdout を子に渡したので、子の孫が出力を持ったまま残っていても枠のプロセスは待たない（その扱いは Claude Code が決める）。
 */
function exitWith(exitCode) {
  process.exitCode = exitCode;
  setTimeout(() => process.exit(exitCode), 1000).unref();
}

async function main() {
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
    process.once(signal, () => {
      killLiveGroups();
      process.exit(128 + constants.signals[signal]);
    });
  }
  const [kind, rawIndex] = process.argv.slice(2);
  const index = Number(rawIndex ?? 0);
  if (!SLOT_KINDS.includes(kind) || !Number.isInteger(index) || index < 0) {
    process.stderr.write(`repo-hooks: unknown slot ${process.argv.slice(2).join(' ')}\n`);
    exitWith(1);
    return;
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
    result = await runSlot(kind, index, input);
  } catch (error) {
    // 中継自体の不具合で全ツールを止めない。理由は残りの枠だけが知らせる（枠ごとに同じ知らせを出さないため）。
    log({ event: input?.hook_event_name, slot: `${kind}${index}`, result: 'error', message: String(error?.stack ?? error) });
    if (kind === 'rest') process.stdout.write(JSON.stringify({ systemMessage: `repo-hooks bridge failed: ${error?.message ?? error}` }));
    exitWith(0);
    return;
  }
  if (result.stdout) process.stdout.write(result.stdout);
  exitWith(result.exitCode);
}

// プラグインのディレクトリが symlink でも動くよう、実体のパスで比べる。
const invokedPath = process.argv[1] ? realpathOrNull(resolve(process.argv[1])) : null;
if (invokedPath && import.meta.url === pathToFileURL(invokedPath).href) {
  await main();
}
