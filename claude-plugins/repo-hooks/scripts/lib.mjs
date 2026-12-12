// repo-hooks の共通部品: 対象のリポジトリを決め、そのリポジトリの hook を動かしてよいかを判定する。
//
// 依存を持たない（node の標準ライブラリだけ）。どのリポジトリにも node はあるが bun があるとは限らないため。

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';

import { say } from './message.mjs';

/** 中継の対象にする GitHub の owner。自分のリポジトリの hooks だけを実行する。 */
export const DEFAULT_OWNERS = ['tktcorporation'];

export function ownersFrom(env) {
  return env.REPO_HOOKS_OWNERS ? env.REPO_HOOKS_OWNERS.split(',').map((owner) => owner.trim()).filter(Boolean) : DEFAULT_OWNERS;
}

// セッションに GIT_DIR などがあると、git はどのディレクトリでもそのリポジトリを答える。パスから決めるために外す。
export const REPOSITORY_OVERRIDES = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_NAMESPACE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES'];

function gitEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  for (const name of REPOSITORY_OVERRIDES) delete env[name];
  return env;
}

function git(dir, args) {
  const result = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', env: gitEnv() });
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

// git が親をたどってもリポジトリを見つけられなかったときの文（LC_ALL=C）。
const OUTSIDE_REPOSITORY = /^fatal: not a git repository \(or any (?:of the )?parent/m;

/**
 * パスがどのリポジトリの作業ツリーにあるかを git に尋ねる。たどり方（祖先・symlink・サブモジュール・.git の中）は
 * git 自身に任せ、こちらでは解釈しない。
 * 返り値は { root }（作業ツリーの中）、{ outside }（リポジトリの外か、.git の中・bare など作業ツリーでない場所）、
 * { unreadable, cause }（git がリポジトリを読めなかった。git が無い、safe.directory で拒まれる、設定が壊れているなど）。
 * unreadable は、git を使わずに見て対象になりうる（.git を持つ最も近い祖先が設定を持つ）ときだけ返し、ほかは外とする。
 */
export function locate(path) {
  if (typeof path !== 'string' || !isAbsolute(path)) return { outside: true };
  const dir = existingDirectory(resolve(path));
  if (!dir) return { outside: true };
  // 「リポジトリの外」は、git が親をたどって見つけられなかったときの決まった文で見分ける（LC_ALL=C で英語に固定する）。
  // 「not a git repository: <gitdir>」（.git が指す先が消えた worktree・サブモジュール）を含め、それ以外の失敗は、対象になりうるときだけ
  // 読めなかったものとする。
  const inside = spawnSync('git', ['-C', dir, 'rev-parse', '--is-inside-work-tree'], { encoding: 'utf8', env: gitEnv({ LC_ALL: 'C' }) });
  if (inside.error) return unreadableIfCandidate(dir, say`git is not available`);
  if (inside.status !== 0) return OUTSIDE_REPOSITORY.test(inside.stderr ?? '') ? { outside: true } : unreadableIfCandidate(dir, say`git could not read the repository`);
  if (inside.stdout.trim() !== 'true') return { outside: true };
  const root = git(dir, ['rev-parse', '--show-toplevel']);
  return root ? { root } : unreadableIfCandidate(dir, say`git could not read the repository`);
}

/**
 * git が答えられないとき、.git を持つ最も近い祖先が設定を持つ（対象になりうる）ならだけ読めなかったものとする。
 * git と同じく GIT_CEILING_DIRECTORIES の上へはたどらない。
 */
function unreadableIfCandidate(dir, cause) {
  const ceilings = new Set((process.env.GIT_CEILING_DIRECTORIES ?? '').split(':').filter(Boolean).map((path) => resolve(path)));
  for (let current = dir; ; current = dirname(current)) {
    if (current !== dir && ceilings.has(current)) return { outside: true };
    if (existsSync(join(current, '.git'))) return hasRepoSettings(current) ? { unreadable: dir, cause } : { outside: true };
    if (dirname(current) === current) return { outside: true };
  }
}

function hasRepoSettings(root) {
  return ['settings.json', 'settings.local.json'].some((name) => existsSync(join(root, '.claude', name)));
}

function eligible(root, owners) {
  return hasRepoSettings(root) && isAllowedRepo(root, owners);
}

/**
 * イベントの対象のリポジトリ。入力の cwd（Claude が cd した後のディレクトリ。hooks の文書）があるリポジトリを使い、
 * そこが対象にならないとき（リポジトリの外、設定が無い、許可していない owner）だけ、ファイルのツールが触るパスの
 * リポジトリを使う。どちらも、そのパスを含む作業ツリー 1 つだけを見る（サブモジュールの親やほかのクローンは探さない）。
 * コマンドの文字列やツールの入力のリポジトリ名からは推し量らない。
 * 返り値は { roots, unreadable, cause, fromCwd }。unreadable は git が読めなかったディレクトリ（cause はその理由）で、あれば対象は決めない
 * （黙って通るか、別のリポジトリで動いてしまうため）。
 */
export function resolveTarget(input, owners = DEFAULT_OWNERS) {
  const here = locate(input?.cwd);
  if (here.unreadable) return { roots: [], unreadable: here.unreadable, cause: here.cause, fromCwd: true };
  if (here.root && eligible(here.root, owners)) return { roots: [here.root], unreadable: null, fromCwd: true };
  const toolInput = input && typeof input.tool_input === 'object' && input.tool_input ? input.tool_input : {};
  const roots = new Set();
  for (const path of [toolInput.file_path, toolInput.notebook_path, toolInput.path]) {
    if (typeof path !== 'string') continue;
    const found = locate(path);
    if (found.unreadable) return { roots: [], unreadable: found.unreadable, cause: found.cause, fromCwd: false };
    if (found.root && eligible(found.root, owners)) roots.add(found.root);
  }
  return { roots: [...roots], unreadable: null, fromCwd: false };
}

/** 対象のリポジトリの最上位ディレクトリの一覧（resolveTarget の roots）。 */
export function resolveRepoRoots(input, owners = DEFAULT_OWNERS) {
  return resolveTarget(input, owners).roots;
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
  // ~/.claude/settings.json は利用者の設定で、フォルダの設定ではない。リポジトリの最上位（.git がある）で始めたときだけ数える。
  // Claude Code は git を通さずに設定を読むので、ここでも git には尋ねない（git が読めないリポジトリでも Claude Code は hooks を動かす）。
  return Boolean(project && hasRepoSettings(project) && existsSync(join(project, '.git')));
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
          // timeout・async は比べず、配布元の値で動く（README の「対象外と限界」）。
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
