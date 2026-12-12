// repo-hooks の共通部品: 対象のリポジトリを決め、そのリポジトリの hook を動かしてよいかを判定する。
//
// 依存を持たない（node の標準ライブラリだけ）。どのリポジトリにも node はあるが bun があるとは限らないため。

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';

import { say } from './message.mjs';

/** 中継の対象にする GitHub の owner。自分のリポジトリの hooks だけを実行する。 */
export const DEFAULT_OWNERS = ['tktcorporation'];

export function ownersFrom(env) {
  return env.REPO_HOOKS_OWNERS ? env.REPO_HOOKS_OWNERS.split(',').map((owner) => owner.trim()).filter(Boolean) : DEFAULT_OWNERS;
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

/**
 * パスを含む作業ツリーの最上位。.git の中（ワークツリーやサブモジュールの git ディレクトリを含む）は、git が作業ツリーの外と
 * 答えるので、最初の .git の手前のディレクトリの作業ツリーとして扱う。そこで git や gh を使っても hook を外れないため。
 */
function toplevelOf(path) {
  if (typeof path !== 'string' || !isAbsolute(path)) return null;
  // `..` を先に畳む。字面のまま .git を探したり祖先をたどったりすると、`a/.git/../../b/x` が a に当たる。
  const normalized = resolve(path);
  const parts = normalized.split(sep);
  const inGitDir = parts.indexOf('.git');
  const dir = existingDirectory(inGitDir > 0 ? parts.slice(0, inGitDir).join(sep) || sep : normalized);
  return dir ? git(dir, ['rev-parse', '--show-toplevel']) : null;
}

/** 最上位から、サブモジュールの親へたどったリポジトリの並び（近い順）。 */
function repoChainFrom(toplevel) {
  const chain = [];
  for (let current = toplevel; current && chain.length < 10; current = git(current, ['rev-parse', '--show-superproject-working-tree'])) {
    chain.push(current);
  }
  return chain;
}

/** パスの作業ツリーから、サブモジュールの親へたどったリポジトリの並び（パスに近い順）。 */
export function chainOf(path) {
  const top = toplevelOf(path);
  return top ? repoChainFrom(top) : [];
}

function hasRepoSettings(root) {
  return ['settings.json', 'settings.local.json'].some((name) => existsSync(join(root, '.claude', name)));
}

/**
 * cwd のリポジトリの並びから pick で選ぶ。選べなければ、ファイルのツールが触るパスのリポジトリの並びから選ぶ。
 * 入力の cwd は Claude が cd した後のディレクトリ（hooks の文書）。コマンドの文字列やツールの入力のリポジトリ名からは
 * 推し量らない。推し量ると、書き方の数だけ取り違える経路ができるため。
 */
function rootsFrom(input, pick) {
  const fromCwd = pick(chainOf(input?.cwd));
  if (fromCwd.length > 0) return fromCwd;
  const toolInput = input && typeof input.tool_input === 'object' && input.tool_input ? input.tool_input : {};
  return [...new Set([toolInput.file_path, toolInput.notebook_path, toolInput.path].flatMap((path) => pick(chainOf(path))))];
}

/**
 * イベントの対象のリポジトリの最上位ディレクトリの一覧。どれも設定を持つ許可した owner の git リポジトリで、
 * サブモジュールからは親へたどる（設定を持つサードパーティのサブモジュールは飛ばし、その親の hooks を使う）。
 */
export function resolveRepoRoots(input, owners = DEFAULT_OWNERS) {
  return rootsFrom(input, (chain) => chain.filter((root) => hasRepoSettings(root) && isAllowedRepo(root, owners)).slice(0, 1));
}

/**
 * resolveRepoRoots が見る cwd とファイルのパスについて、そのディレクトリから上へたどって .git を持つディレクトリを
 * すべて git で開き、開けなかったもの（git が無い、safe.directory で拒まれる、設定が壊れているなど）を返す。
 * 止める hook はこれが 1 つでもあれば、どの経路で対象を決めるかによらず動かせなかったものとして扱う。
 * 対象を決める処理（サブモジュールから親へ・cwd からファイルのパスへ）は、git が読めないと黙って別の結論になるため、
 * その処理ごとではなくここで 1 回確かめる。
 */
export function unreadableRepoPaths(input) {
  const toolInput = input && typeof input.tool_input === 'object' && input.tool_input ? input.tool_input : {};
  const unreadable = new Set();
  for (const path of [input?.cwd, toolInput.file_path, toolInput.notebook_path, toolInput.path]) {
    if (typeof path !== 'string' || !isAbsolute(path)) continue;
    // symlink 越しのパスは、字面の祖先と実パスの祖先が違う（サブモジュールの親が実パスの側にだけある）ので、両方をたどる。
    const start = existingDirectory(resolve(path));
    for (let current of new Set([start, start && realpathOrNull(start)])) {
      while (current) {
        // 対象は --show-toplevel で決めるので、同じ問いで確かめる。core.bare や core.worktree で作業ツリーが別の場所を
        // 指すと --git-dir は通っても対象から外れ、止める hook が黙って通ってしまう。
        if (existsSync(join(current, '.git'))) {
          const top = git(current, ['rev-parse', '--show-toplevel']);
          if (top === null || realpathOrNull(top) !== realpathOrNull(current)) unreadable.add(current);
        }
        const parent = dirname(current);
        current = parent === current ? null : parent;
      }
    }
  }
  return [...unreadable];
}

/**
 * cwd の直下にある、設定を持ち許可した owner の git リポジトリ。対象を決めるのには使わず、cwd がリポジトリの
 * 外で hooks が動かなかったときに、どこへ cd すればよいかを知らせるためだけに使う（プロジェクトのスレッドは
 * リポジトリを作業ディレクトリの直下に置く）。
 */
export function governedChildren(cwd, owners = DEFAULT_OWNERS) {
  if (typeof cwd !== 'string' || !isAbsolute(cwd) || !existsSync(cwd)) return [];
  try {
    return readdirSync(cwd, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
      .map((entry) => join(cwd, entry.name))
      .filter((dir) => existsSync(join(dir, '.git')) && hasRepoSettings(dir) && isAllowedRepo(dir, owners));
  } catch {
    return [];
  }
}

/**
 * リモートの URL から GitHub の `owner/repo` を取り出す（小文字、末尾の .git は除く）。github.com か、
 * クラウド環境の git の中継（localhost・127.0.0.1 の `/git/<owner>/<repo>` か `/git/github.com/<owner>/<repo>`、
 * `api.anthropic.com/v1/code/agent-proxy/git/github.com/<owner>/<repo>`）だけを認め、それ以外は null。
 */
export function repoOfRemote(url) {
  if (typeof url !== 'string') return null;
  const tidy = (owner, repo) => (owner && repo ? `${owner}/${repo.replace(/\.git$/, '')}`.toLowerCase() : null);
  // scp の書き方（ユーザー名を省いた github.com:owner/repo も remote の URL として有効）。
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
  // クラウドの git の中継（Anthropic の agent-proxy）。clone はここを通る。
  if (parsed.hostname.toLowerCase() === 'api.anthropic.com' && segments.slice(0, 5).join('/') === 'v1/code/agent-proxy/git/github.com') {
    return segments.length >= 7 ? tidy(segments[5], segments[6]) : null;
  }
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

/**
 * origin の設定に書かれた URL。`git remote get-url` は insteadOf で書き換えた先（git の中継など）を返すので、
 * 書き換える前の値を読む。URL が 1 つでなければ null。
 */
function originUrl(root) {
  const urls = git(root, ['config', '--get-all', 'remote.origin.url'])?.split('\n').filter(Boolean) ?? [];
  return urls.length === 1 ? urls[0] : null;
}

function isAllowedOwner(owner, owners) {
  return Boolean(owner) && owners.some((allowed) => allowed.toLowerCase() === owner.toLowerCase());
}

/** リポジトリの origin が許可した owner のものか。手元の git の設定だけで判定する。 */
export function isAllowedRepo(root, owners = DEFAULT_OWNERS) {
  return isAllowedOwner(ownerOfRemote(originUrl(root)), owners);
}

export function realpathOrNull(path) {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

/**
 * Claude Code がこのセッションでフォルダの hooks を自分で読んでいるか。セッションを始めたディレクトリがリポジトリの最上位で設定があれば、
 * Claude Code はその hooks をセッションの間ずっと動かす（cd した先のリポジトリでも、入力の cwd はそこを指す）。
 * そのセッションで中継すると、同じリポジトリでは二重に動き、別のリポジトリでは Claude Code 自身の決め方と
 * 中継の決め方が混ざるので、リポジトリによらず中継しない。
 * CLAUDE_CODE_STARTER_READS_FOLDER_SETTINGS は公開の文書に無い環境変数で、claude.ai のプロジェクトの
 * クラウドのセッションで 0 になっているのを確かめた（その環境はフォルダの設定を適用しないと settings の文書の
 * 「Settings in cloud sessions」にある）。0 のときは、セッションのディレクトリに設定があっても読んでいないものとして扱う。
 */
export function nativeHooksActive(projectDir, env = process.env) {
  if (!projectDir || env.CLAUDE_CODE_STARTER_READS_FOLDER_SETTINGS === '0') return false;
  const project = realpathOrNull(projectDir);
  // ~/.claude/settings.json は利用者の設定で、フォルダの設定ではない。リポジトリの最上位で始めたときだけ数える。
  if (!project || !hasRepoSettings(project)) return false;
  const top = git(project, ['rev-parse', '--show-toplevel']);
  return Boolean(top && realpathOrNull(top) === project);
}

/** settings.json と settings.local.json の hooks を合わせる。disableAllHooks は local が優先する。 */
export function readHooks(root, errors = []) {
  const merged = {};
  let disabled = false;
  for (const name of ['settings.json', 'settings.local.json']) {
    const file = join(root, '.claude', name);
    if (!existsSync(file)) continue;
    let text;
    try {
      text = readFileSync(file, 'utf8');
    } catch (error) {
      errors.push(say`repo-hooks could not read ${file}, so none of its hooks ran: ${error?.code ?? 'read failed'}`);
      continue;
    }
    let settings;
    try {
      settings = JSON.parse(text);
    } catch {
      // JSON.parse のメッセージはファイルの中身を引用するので載せない（チェックアウト中のブランチの文字がそのまま Claude へ届く）。
      errors.push(say`repo-hooks could not read ${file}, so none of its hooks ran: it is not valid JSON`);
      continue;
    }
    if (typeof settings?.disableAllHooks === 'boolean') disabled = settings.disableAllHooks;
    for (const [event, groups] of Object.entries(settings?.hooks ?? {})) {
      if (Array.isArray(groups)) merged[event] = [...(merged[event] ?? []), ...groups];
    }
  }
  return disabled ? {} : merged;
}

/**
 * リポジトリ自身の設定が、このイベントのこの matcher に同じ command の hook を持つか。
 * プラグインの hooks.json は配布元（tktcorporation/.github）の設定から作るので、配布が遅れていたり
 * 独自に変えていたりするリポジトリでは、そのリポジトリが持つ hook だけを動かす。
 */
export function declaresHandler(root, event, matcher, command, errors = [], fields = {}) {
  const groups = readHooks(root, errors)[event] ?? [];
  return groups.some(
    (group) =>
      sameMatcher(group?.matcher, matcher) &&
      Array.isArray(group?.hooks) &&
      group.hooks.some(
        (hook) =>
          hook?.type === 'command' &&
          hook.command === command &&
          // 条件を絞ったり止め方を変えたりしたリポジトリでは、配布元の条件のまま動かさない。
          (hook.onFailure ?? '') === (fields.onFailure ?? '') &&
          (hook.if ?? '') === (fields.if ?? ''),
      ),
  );
}

/** matcher の省略・空文字・"*" はどれも全部に当たる（hooks の文書）。 */
function sameMatcher(a, b) {
  const all = (value) => value === undefined || value === null || value === '' || value === '*';
  return all(a) ? all(b) : a === b;
}

const NOTICE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * 同じ知らせは同じセッションで 1 回だけ出す（1 回のツールの呼び出しで hook の数だけ同じ理由が出ないように、
 * 理由ごとにまとめる）。記録先が無ければ毎回出す。セッションの記録は 7 日で消す。
 */
export function firstTimeInSession(text, input, env) {
  const dataDir = env.CLAUDE_PLUGIN_DATA;
  if (!dataDir || typeof input?.session_id !== 'string') return true;
  const notices = join(dataDir, 'notices');
  const session = createHash('sha256').update(input.session_id).digest('hex');
  const dir = join(notices, session);
  const marker = join(dir, createHash('sha256').update(String(text)).digest('hex'));
  try {
    mkdirSync(dir, { recursive: true });
    // 同じツールの呼び出しの hook は並んで動くので、作るのと確かめるのを 1 回の操作にする。
    writeFileSync(marker, '', { flag: 'wx' });
  } catch (error) {
    if (error?.code === 'EEXIST') return false;
    // 記録できなければ毎回出す
    return true;
  }
  try {
    for (const entry of readdirSync(notices)) {
      try {
        const old = join(notices, entry);
        if (Date.now() - statSync(old).mtimeMs > NOTICE_TTL_MS) rmSync(old, { recursive: true, force: true });
      } catch {
        // ほかのプロセスが先に消した
      }
    }
  } catch {
    // 片付けられなくても知らせは変えない
  }
  return true;
}
