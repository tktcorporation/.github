// repo-hooks の共通部品: 対象のリポジトリを決め、そのリポジトリの hook を動かしてよいかを判定する。
//
// 依存を持たない（node の標準ライブラリだけ）。どのリポジトリにも node はあるが bun があるとは限らないため。

import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';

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
/**
 * コマンドのどこかにある cd・pushd・git -C。cwd がリポジトリの外のときだけ使う。git の -C の前の大域オプション
 * （-c k=v、--no-pager、--git-dir=… など）と、cd -- も読む。
 */
const ANY_TARGET = new RegExp(
  String.raw`(?:^|[\s;&|(])(?:(?:cd|pushd)(?:\s+--)?|git(?:\s+(?:-c\s*\S+|--[\w-]+(?:=\S+)?|-[pP]))*\s+-C)\s+${WORD}`,
  'g',
);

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
 * すべての cd・pushd・git -C の行き先（相対パス・~・$HOME も解決する）から集める。どれも無ければ、cwd の直下で
 * 設定を持ち許可した owner の git リポジトリをすべて返す（プロジェクトのスレッドはリポジトリを作業ディレクトリの
 * 直下に置く）。ツールの入力が GitHub のリポジトリを名指しするときは、origin がそのリポジトリのものに絞り、
 * 許可した owner のリポジトリなのに当たるものが無ければ errors に理由を足す。2 つ以上残れば、呼び出し側が
 * 動かせなかったものとして扱う。
 */
export function resolveRepoRoots(input, owners = DEFAULT_OWNERS, home = process.env.HOME, errors = []) {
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
  let repos = children
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .map((entry) => join(cwd, entry.name))
    .filter((dir) => existsSync(join(dir, '.git')) && hasRepoSettings(dir) && isAllowedRepo(dir, owners));
  const named = namedGitHubRepo(toolInput);
  if (named) {
    repos = repos.filter((dir) => repoOfRemote(originUrl(dir, 'origin')) === named);
    // 名指ししたリポジトリが cwd の直下に無いときは、対象を決められない。ほかのリポジトリで動かすと、
    // 名指ししたリポジトリの検査の代わりに別の検査が走り、空のまま返すとゲートが動かないまま通る。
    if (repos.length === 0 && isAllowedOwner(named.split('/')[0], owners)) {
      errors.push(`${named} is not checked out under ${cwd}; run it from inside the repository`);
    }
  }
  return repos.map((dir) => git(dir, ['rev-parse', '--show-toplevel']) ?? dir);
}

const REPO_NAME = /^[\w.-]+\/[\w.-]+$/;

/**
 * ツールの入力が名指しする GitHub のリポジトリ（owner/repo を小文字で）。MCP の GitHub のツールの別名
 * （owner と repo・repository_full_name・repo_full_name）と、Bash の gh の -R・--repo・`gh api repos/<owner>/<repo>`
 * を読む。名指しが無いか食い違えば null（絞らない）。
 */
export function namedGitHubRepo(toolInput) {
  const names = [toolInput.repository_full_name, toolInput.repo_full_name].filter((value) => value !== undefined);
  if (toolInput.owner !== undefined || toolInput.repo !== undefined) {
    // 片方だけなら名指しとして読めないので、絞らない（null）に倒す。
    names.push(typeof toolInput.owner === 'string' && typeof toolInput.repo === 'string' ? `${toolInput.owner}/${toolInput.repo}` : null);
  }
  if (typeof toolInput.command === 'string') {
    for (const match of toolInput.command.matchAll(/(?:^|\s)(?:-R|--repo)(?:\s+|=)["']?([^\s"']+)/g)) {
      names.push(match[1].split('/').slice(-2).join('/'));
    }
    for (const match of toolInput.command.matchAll(/\brepos\/([\w.-]+\/[\w.-]+)/g)) names.push(match[1]);
  }
  if (names.length === 0 || !names.every((name) => typeof name === 'string' && REPO_NAME.test(name))) return null;
  const lower = [...new Set(names.map((name) => name.toLowerCase()))];
  return lower.length === 1 ? lower[0] : null;
}

/** 対象のリポジトリが 1 つに決まればそれを、決まらなければ null を返す。 */
export function resolveRepoRoot(input, owners = DEFAULT_OWNERS, home = process.env.HOME) {
  const roots = resolveRepoRoots(input, owners, home);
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
  const originRepo = repoOfRemote(originUrl(root, 'origin'));
  const names = (git(root, ['remote']) ?? '').split('\n').filter(Boolean);
  return {
    originRepo,
    names: names.filter((name) => name === 'origin' || (originRepo && repoOfRemote(originUrl(root, name)) === originRepo)),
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

