// repo-hooks の共通部品: 対象のリポジトリを決め、そのリポジトリの hook を動かしてよいかを判定する。
//
// 依存を持たない（node の標準ライブラリだけ）。どのリポジトリにも node はあるが bun があるとは限らないため。

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, sep } from 'node:path';

import { list, say } from './message.mjs';

/** 中継の対象にする GitHub の owner。自分のリポジトリの hooks だけを実行する。 */
export const DEFAULT_OWNERS = ['tktcorporation'];

export function ownersFrom(env) {
  return env.REPO_HOOKS_OWNERS ? env.REPO_HOOKS_OWNERS.split(',').map((owner) => owner.trim()).filter(Boolean) : DEFAULT_OWNERS;
}

function git(dir, args) {
  const result = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
  return result.status === 0 ? result.stdout.trim() : null;
}

/** 信頼の確かめで使う git。失敗を空の結果と取り違えないよう、失敗は投げる（無いことを終了コード 1 で返す問い合わせだけ空にする）。 */
class GitFailed extends Error {}
function gitStrict(dir, args, { missingOk = false } = {}) {
  const result = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (result.status === 0) return result.stdout.trim();
  if (missingOk && result.status === 1) return '';
  throw new GitFailed();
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
function settingsRootFrom(toplevel, owners, requireSettings = true) {
  let current = toplevel;
  for (let depth = 0; current && depth < 10; depth += 1) {
    if ((!requireSettings || hasRepoSettings(current)) && isAllowedRepo(current, owners)) return current;
    current = git(current, ['rev-parse', '--show-superproject-working-tree']);
  }
  return null;
}

function hasRepoSettings(root) {
  return ['settings.json', 'settings.local.json'].some((name) => existsSync(join(root, '.claude', name)));
}

/** パスを含むリポジトリのうち、設定を持ち許可した owner のもの（サブモジュールなら親をたどる）。 */
function settingsRootOf(path, owners, requireSettings = true) {
  const root = toplevelOf(path);
  return root ? settingsRootFrom(root, owners, requireSettings) : null;
}

/**
 * イベントの対象のリポジトリの最上位ディレクトリの一覧。どれも設定を持つ許可した owner の git リポジトリ。
 * 入力の cwd（Claude が cd した後のディレクトリ。hooks の文書）がそうしたリポジトリの中なら、それだけを返す。
 * cwd がリポジトリの外なら、ファイルのツールが触るパスのリポジトリを返す。コマンドの文字列やツールの入力の
 * リポジトリ名からは推し量らない。推し量ると、書き方の数だけ取り違える経路ができるため。
 */
export function resolveRepoRoots(input, owners = DEFAULT_OWNERS, { requireSettings = true } = {}) {
  const fromCwd = settingsRootOf(input?.cwd, owners, requireSettings);
  if (fromCwd) return [fromCwd];
  const toolInput = input && typeof input.tool_input === 'object' && input.tool_input ? input.tool_input : {};
  const paths = [toolInput.file_path, toolInput.notebook_path, toolInput.path];
  return [...new Set(paths.map((path) => settingsRootOf(path, owners, requireSettings)).filter(Boolean))];
}

/**
 * 設定の有無を見ずに、resolveRepoRoots と同じ決め方で選んだ許可した owner のリポジトリ。止める hook は、
 * 設定を消したコミットでも黙って通らないよう、設定を読む前にこれらの信頼を確かめる。
 */
export function candidateRepoRoots(input, owners = DEFAULT_OWNERS) {
  return resolveRepoRoots(input, owners, { requireSettings: false });
}

/**
 * resolveRepoRoots が見る cwd とファイルのパスのうち、上のどこかに .git があるのに git が最上位を答えないもの
 * （git が無い、safe.directory で拒まれる、設定が壊れているなど）。止める hook は、対象を決められないこれらを動かせなかったものとして扱う。
 */
export function unreadableRepoPaths(input) {
  const toolInput = input && typeof input.tool_input === 'object' && input.tool_input ? input.tool_input : {};
  return [input?.cwd, toolInput.file_path, toolInput.notebook_path, toolInput.path].filter((path) => {
    if (typeof path !== 'string' || !isAbsolute(path)) return false;
    const dir = existingDirectory(path);
    // .git の中やベアリポジトリは、作業ツリーが無いので最上位を答えないが、git は読めている。
    if (!dir) return false;
    if (git(dir, ['rev-parse', '--git-dir']) !== null) {
      // サブモジュールは親の設定が壊れていても読めるので、親へたどれなかったのが親を読めないためでないかを確かめる。
      const top = toplevelOf(path);
      return top !== null && unreadableAbove(top);
    }
    let current = dir;
    while (current) {
      if (existsSync(join(current, '.git'))) return toplevelOf(path) === null;
      const parent = dirname(current);
      current = parent === current ? null : parent;
    }
    return false;
  });
}

/** top より上にある .git のリポジトリのどれかを、git が読めないか（入れ子のサブモジュールの、さらに上の親も見る）。 */
function unreadableAbove(top) {
  let current = dirname(top);
  while (current) {
    if (existsSync(join(current, '.git'))) {
      const above = git(current, ['rev-parse', '--show-toplevel']);
      return above === null || unreadableAbove(above);
    }
    const parent = dirname(current);
    current = parent === current ? null : parent;
  }
  return false;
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

/** 対象のリポジトリが 1 つに決まればそれを、決まらなければ null を返す。 */
export function resolveRepoRoot(input, owners = DEFAULT_OWNERS) {
  const roots = resolveRepoRoots(input, owners);
  return roots.length === 1 ? roots[0] : null;
}

/**
 * リモートの URL から GitHub の `owner/repo` を取り出す（小文字、末尾の .git は除く）。github.com か、
 * クラウド環境の git の中継（localhost・127.0.0.1 の `/git/<owner>/<repo>` か `/git/github.com/<owner>/<repo>`、
 * `api.anthropic.com/v1/code/agent-proxy/git/github.com/<owner>/<repo>`）だけを認め、それ以外は null。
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
  // クラウドの git の中継（Anthropic の agent-proxy）。clone はここを通り、FETCH_HEAD にもこの URL が書かれる。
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
 * リモートの設定に書かれた URL。`git remote get-url` は insteadOf で書き換えた先（git の中継など）を返すので、
 * 書き換える前の値を読む。URL が 1 つでなければ null。
 */
export function originUrl(root, name) {
  const urls = git(root, ['config', '--get-all', `remote.${name}.url`])?.split('\n').filter(Boolean) ?? [];
  return urls.length === 1 ? urls[0] : null;
}

function isAllowedOwner(owner, owners) {
  return Boolean(owner) && owners.some((allowed) => allowed.toLowerCase() === owner.toLowerCase());
}

/** リポジトリの origin が許可した owner のものか。手元の git の設定だけで判定する。 */
export function isAllowedRepo(root, owners = DEFAULT_OWNERS) {
  return isAllowedOwner(ownerOfRemote(originUrl(root, 'origin')), owners);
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
 * CLAUDE_CODE_STARTER_READS_FOLDER_SETTINGS は公開の文書に無い環境変数で、claude.ai のプロジェクトの
 * クラウドのセッションで 0 になっているのを確かめた（その環境はフォルダの設定を適用しないと settings の文書の
 * 「Settings in cloud sessions」にある）。0 のときは、セッションのディレクトリがリポジトリでも読んでいないものとして扱う。
 */
export function nativeHooksActive(root, projectDir, env = process.env) {
  if (!projectDir || env.CLAUDE_CODE_STARTER_READS_FOLDER_SETTINGS === '0') return false;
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
      // JSON.parse のメッセージはファイルの中身を引用するので載せない（信頼しないコミットの文字が Claude へ届く）。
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

export function isInside(path, root) {
  const a = realpathOrNull(path);
  const b = realpathOrNull(root);
  return Boolean(a && b && (a === b || a.startsWith(`${b}${sep}`)));
}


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
  const common = gitStrict(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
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
 * 途中のマージ・cherry-pick・revert・rebase が取り込もうとしているコミット（この worktree の MERGE_HEAD など）。
 */
function pendingHeads(root) {
  return ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'REBASE_HEAD'].flatMap((name) => {
    const file = gitStrict(root, ['rev-parse', '--path-format=absolute', '--git-path', name]);
    if (!existsSync(file)) return [];
    return readFileSync(file, 'utf8').split('\n').map((line) => line.trim()).filter((line) => /^[0-9a-f]{40,64}$/.test(line));
  });
}

/**
 * origin と同じ GitHub リポジトリを指すリモートの名前。clone の URL の書き方（https・ssh・クラウドの中継）が違っても
 * 同じリポジトリなら同じものとして扱う。
 */
function originRemotes(root) {
  const urlOf = (name) => {
    const urls = gitStrict(root, ['config', '--get-all', `remote.${name}.url`], { missingOk: true }).split('\n').filter(Boolean);
    return urls.length === 1 ? urls[0] : null;
  };
  const originRepo = repoOfRemote(urlOf('origin'));
  const all = gitStrict(root, ['remote']).split('\n').filter(Boolean);
  return {
    originRepo,
    all,
    names: all.filter((name) => name === 'origin' || (originRepo && repoOfRemote(urlOf(name)) === originRepo)),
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
  try {
    return untrustedReasonOrThrow(root);
  } catch (error) {
    // 確かめられないときは動かさない。
    if (error instanceof GitFailed) return say`git could not read the refs and settings needed to check this checkout`;
    throw error;
  }
}

function untrustedReasonOrThrow(root) {
  const head = gitStrict(root, ['rev-parse', '--verify', '-q', 'HEAD'], { missingOk: true });
  if (!head) return null;
  const { originRepo, names, all: remotes } = originRemotes(root);
  // ブランチが追う先は、そのブランチのコミットの出どころの記録。今いるブランチだけでなく、すべてのブランチの記録を読む
  // （PR のブランチから別のブランチへ移ってマージしても、取り込んだコミットの出どころは残る）。
  const tracking = new Map();
  for (const line of gitStrict(root, ['config', '--get-regexp', '^branch\\..*\\.(merge|remote)$'], { missingOk: true }).split('\n')) {
    const fields = /^branch\.(.+)\.(merge|remote) (.*)$/.exec(line);
    if (!fields) continue;
    const [, name, key, value] = fields;
    tracking.set(name, { ...tracking.get(name), [key]: value });
  }
  const tracksOutside = (name) => {
    const { merge, remote } = tracking.get(name) ?? {};
    if (merge?.startsWith('refs/pull/')) return say`the branch ${name} tracks ${merge}`;
    // 追う先は、リモートの名前か URL（gh が対応するリモートを見つけられないと URL を書く）。
    const sameRepo = remote === '.' || names.includes(remote) || (originRepo && repoOfRemote(remote) === originRepo);
    if (remote && !sameRepo) return say`the branch ${name} tracks ${remote}, which is not origin`;
    return null;
  };
  const branch = gitStrict(root, ['symbolic-ref', '-q', '--short', 'HEAD'], { missingOk: true });
  const own = branch ? tracksOutside(branch) : null;
  if (own) return own;
  // 各リモートの fetch の refspec を、写す先の ref の型と、信頼できる写し方か（origin のリポジトリの refs/heads/ から）に分ける。
  const mappings = remotes.flatMap((name) =>
    gitStrict(root, ['config', '--get-all', `remote.${name}.fetch`], { missingOk: true })
      .split('\n')
      .map((spec) => /^\+?([^:]*):(refs\/[^:]+)$/.exec(spec.trim()))
      .filter(Boolean)
      .map(([, source, destination]) => ({
        pattern: refPattern(destination),
        // origin のブランチだけ。タグは手元でも同じ名前空間に作れるので、写す refspec があっても信頼の材料にしない。
        trusted: names.includes(name) && source.startsWith('refs/heads/'),
      })),
  );
  // refs/remotes と refs/pull に加えて、信頼できない写し方が写す先の ref は名前空間によらず見る（+refs/heads/*:refs/fork/* など）。
  const untrustedMappings = mappings.filter((mapping) => !mapping.trusted);
  const refs = gitStrict(root, ['for-each-ref', '--format=%(refname)'])
    .split('\n')
    .filter((ref) => ref.startsWith('refs/remotes/') || ref.startsWith('refs/pull/') || untrustedMappings.some((mapping) => mapping.pattern.test(ref)));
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
  // ほかの、外を追うブランチも取り込み元として扱う。
  for (const name of tracking.keys()) {
    if (name !== branch && tracksOutside(name)) outside.push(`refs/heads/${name}`);
  }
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
  // 途中のマージ・cherry-pick・revert・rebase が取り込むコミットは HEAD にまだ無いが、作業ツリーには入っている。
  const tips = [head, ...pendingHeads(root)];
  const unpushedList = gitWithInput(root, ['rev-list', '--ignore-missing', '--stdin', ...tips], `${not}\n`);
  if (unpushedList === null) return say`git could not list the commits of HEAD`;
  const unpushed = new Set(unpushedList.split('\n').filter(Boolean));
  if (unpushed.size === 0 || outside.length === 0) return null;
  const outsideList = gitWithInput(root, ['rev-list', '--ignore-missing', '--stdin'], `${outside.join('\n')}\n${not}\n`);
  if (outsideList === null) return say`git could not list the fetched commits`;
  const fromOutside = outsideList.split('\n').filter(Boolean);
  const shared = fromOutside.find((commit) => unpushed.has(commit));
  if (!shared) return null;
  // 知らせには、そのコミットを実際に含む取り込み元を挙げる。
  const containing = new Set((git(root, ['for-each-ref', '--contains', shared, '--format=%(refname)']) ?? '').split('\n').filter(Boolean));
  // 4 つ見つかれば「…」を付けるかが決まるので、そこで止める（FETCH_HEAD はブランチの数だけ行がある）。
  const candidates = [...new Set(outside)];
  const found = [];
  for (const ref of candidates) {
    if (found.length > 3) break;
    const holds = ref.startsWith('refs/') ? containing.has(ref) : git(root, ['merge-base', '--is-ancestor', shared, ref]) !== null;
    if (holds) found.push(ref);
  }
  const sources = found.length > 0 ? found : candidates;
  const named = sources.slice(0, 3).map((ref) => (ref.startsWith('refs/') ? say`${ref}` : say`${ref.slice(0, 12)} (FETCH_HEAD)`));
  const more = sources.length > 3 ? say`, …` : say``;
  return say`HEAD has commits that are not on origin's branches and were fetched from elsewhere (one of ${list(named)}${more})`;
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
