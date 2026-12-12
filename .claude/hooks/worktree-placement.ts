/**
 * worktree が `.claude/worktrees/<name>` の外に作られていないかを、コマンドの字面ではなく git の状態で確かめる。
 *
 * pre-bash-guard の字面検査は、bash とパーサーの読みが食い違う書き方（コメントに見える CR、行継続、
 * 空のバッククォート、ラッパーコマンドなど）で抜けうる。字面の検査は案内として残し、確認は実行結果の
 * `git worktree list` で取る。Bash の前にセッションごとの基準を記録し、Bash の後に増えた worktree を比べる。
 * 基準より前からある worktree（人が作ったものなど）は対象にしない。
 *
 * 知らせるのは、`worktree` を含むコマンド（このセッションが worktree を作った・動かしたかもしれないとき）の後だけにする。
 * herdr や Codex アプリなど、人の道具が別の場所に作った worktree で、関係のないセッションを止めないため。
 * それ以外のコマンドの後に増えた worktree は、知らせずに既知として記録する。
 *
 * 見逃しうるもの: 同じ頃に別のセッションや人が作った worktree は区別できないので、作った覚えがなければ
 * 人に確かめるよう案内する。エイリアスなど `worktree` を含まない書き方で作ったものは知らせない。
 */
import { realpathSync } from 'node:fs';
import { mkdir, open, readFile, readdir, rename, stat, unlink, utimes, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { $ } from 'bun';
import { gitCommonDir, isRecord } from './hook-utils.ts';

/** 使われていない基準ファイルを消すまでの期間。基準は Bash の前に読むたびに更新時刻を進める。 */
const BASELINE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

interface Baseline {
  /** 基準を取った時点の worktree と、知らせ済みの worktree。どちらも以後は知らせない。 */
  known: string[];
}

/** porcelain 出力の worktree の絶対パス。先頭が主チェックアウト。`-z` は git 2.36 から。 */
export function parseWorktreeList(porcelain: string, separator: '\0' | '\n'): string[] {
  return porcelain
    .split(separator)
    .filter((field) => field.startsWith('worktree '))
    .map((field) => field.slice('worktree '.length));
}

/** `git worktree list` の worktree の絶対パス。先頭が主チェックアウト。git の外なら null。 */
export async function listWorktrees(cwd: string): Promise<string[] | null> {
  const nul = await $`git -C ${cwd} worktree list --porcelain -z`.quiet().nothrow();
  if (nul.exitCode === 0) return parseWorktreeList(nul.text(), '\0');
  const lines = await $`git -C ${cwd} worktree list --porcelain`.quiet().nothrow();
  return lines.exitCode === 0 ? parseWorktreeList(lines.text(), '\n') : null;
}

/** シンボリックリンクを解いた絶対パス。まだ無いパスは、実在するいちばん近い祖先を解いて残りをつなぐ。 */
function realPath(path: string): string {
  const absolute = resolve(path);
  try {
    return realpathSync(absolute);
  } catch {
    const parent = dirname(absolute);
    return parent === absolute ? absolute : join(realPath(parent), basename(absolute));
  }
}

/**
 * 主チェックアウトの `.claude/worktrees/` の下（`feat/x` のような深さも可）にあるか。シンボリックリンクは解いて比べる。
 * `others` を渡すと、その下にある別の worktree の中（入れ子）に作ったものは外とみなす。
 */
export function isPlacedWorktree(path: string, mainCheckout: string, others: readonly string[] = []): boolean {
  const root = realPath(join(mainCheckout, '.claude', 'worktrees')) + sep;
  const target = realPath(path);
  if (!target.startsWith(root)) return false;
  return !others.some((other) => {
    const ancestor = realPath(other) + sep;
    return ancestor.startsWith(root) && target.startsWith(ancestor);
  });
}

/** このコマンドの後に知らせるか。コマンドが読めない入力では知らせる側に倒す。 */
function mayTouchWorktrees(input: unknown): boolean {
  const command = isRecord(input) && isRecord(input.tool_input) ? input.tool_input.command : undefined;
  return typeof command !== 'string' || command.includes('worktree');
}

function sessionKey(input: unknown): string | null {
  if (!isRecord(input)) return null;
  const key = input.session_id ?? input.conversation_id;
  return typeof key === 'string' && key ? key.replace(/[^A-Za-z0-9._-]/gu, '_') : null;
}

/**
 * 比べる対象のリポジトリ。Claude Code は CLAUDE_PROJECT_DIR に主チェックアウトを入れるので、
 * cwd が git の外に移っていても同じリポジトリを見られる。無いときは hook 入力の cwd から解く。
 */
function repositoryOf(input: unknown): string {
  if (process.env.CLAUDE_PROJECT_DIR) return process.env.CLAUDE_PROJECT_DIR;
  return isRecord(input) && typeof input.cwd === 'string' && input.cwd ? input.cwd : process.cwd();
}

async function baselinePath(input: unknown): Promise<string | null> {
  const key = sessionKey(input);
  if (key === null) return null;
  const common = await gitCommonDir(repositoryOf(input));
  return common === null ? null : join(common, 'claude-hooks', 'worktree-baseline', `${key}.json`);
}

async function readBaseline(path: string): Promise<Baseline | null> {
  try {
    const value: unknown = JSON.parse(await readFile(path, 'utf8'));
    if (!isRecord(value) || !Array.isArray(value.known)) return null;
    return { known: value.known.filter((entry): entry is string => typeof entry === 'string') };
  } catch {
    return null;
  }
}

/** 途中まで書いたファイルを読まれないよう、別名に書いてから置き換える。 */
async function writeBaseline(path: string, baseline: Baseline): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, JSON.stringify(baseline));
  await rename(temporary, path);
}

/** 同時に走る post フックが同じ worktree を二度知らせないよう、基準の読み書きをまとめて排他する。取れなければ排他なしで進める。 */
async function withLock<T>(path: string, body: () => Promise<T>): Promise<T> {
  const lock = `${path}.lock`;
  await mkdir(dirname(path), { recursive: true }).catch(() => undefined);
  let held = false;
  for (let attempt = 0; attempt < 100 && !held; attempt++) {
    try {
      await (await open(lock, 'wx')).close();
      held = true;
    } catch {
      const info = await stat(lock).catch(() => null);
      // 落ちたフックが残した古いロックは消す
      if (info !== null && Date.now() - info.mtimeMs > 5000) await unlink(lock).catch(() => undefined);
      else await Bun.sleep(20);
    }
  }
  try {
    return await body();
  } finally {
    if (held) await unlink(lock).catch(() => undefined);
  }
}

async function pruneOldBaselines(directory: string): Promise<void> {
  const names = await readdir(directory).catch(() => [] as string[]);
  const now = Date.now();
  for (const name of names) {
    const path = join(directory, name);
    const info = await stat(path).catch(() => null);
    if (info !== null && now - info.mtimeMs > BASELINE_TTL_MS) await unlink(path).catch(() => undefined);
  }
}

/**
 * Bash の前に呼ぶ。セッションの基準が無ければ今ある worktree を基準として記録し、あれば更新時刻だけ進める。
 * 基準は Bash の前にしか作らない（後で作ると、そのコマンドが外に作ったものまで基準に入ってしまう）。
 */
export async function recordWorktreeBaseline(input: unknown): Promise<void> {
  const path = await baselinePath(input);
  if (path === null) return;
  if ((await readBaseline(path)) !== null) {
    const now = new Date();
    await utimes(path, now, now).catch(() => undefined);
    return;
  }
  const worktrees = await listWorktrees(repositoryOf(input));
  if (worktrees === null) return;
  await writeBaseline(path, { known: worktrees });
  await pruneOldBaselines(dirname(path));
}

/**
 * Bash の後に呼ぶ。基準より後に増えた worktree のうち `.claude/worktrees/` の外にあるものを返し、
 * 知らせ済みとして記録する（同じ worktree は一度だけ知らせる）。`worktree` を含まないコマンドの後は返さずに記録だけする。
 * 基準が無ければ何も返さない。
 */
export async function strayWorktrees(input: unknown): Promise<{ main: string; stray: string[] } | null> {
  const path = await baselinePath(input);
  if (path === null || (await readBaseline(path)) === null) return null;
  return withLock(path, async () => {
    const baseline = await readBaseline(path);
    if (baseline === null) return null;
    const worktrees = await listWorktrees(repositoryOf(input));
    const main = worktrees?.[0];
    if (worktrees === null || main === undefined) return null;
    // 消えた worktree は known から外す（同じ場所に作り直したものは新しく増えたものとして見る）
    const current = new Set(worktrees);
    const known = baseline.known.filter((worktree) => current.has(worktree));
    const added = worktrees.slice(1).filter((worktree) => !known.includes(worktree));
    const others = worktrees.slice(1);
    const stray = mayTouchWorktrees(input)
      ? added.filter(
          (worktree) =>
            !isPlacedWorktree(
              worktree,
              main,
              others.filter((other) => other !== worktree),
            ),
        )
      : [];
    const next = mayTouchWorktrees(input) ? [...known, ...stray] : [...known, ...added];
    if (next.length !== baseline.known.length || next.some((entry, index) => entry !== baseline.known[index]))
      await writeBaseline(path, { known: next });
    return stray.length > 0 ? { main, stray } : null;
  });
}

export function strayWorktreeMessage({ main, stray }: { main: string; stray: readonly string[] }): string {
  const placed = join(main, '.claude', 'worktrees', '<name>');
  return [
    `worktree が ${placed} の外に作られました。このセッションで作ったものなら、${placed} へ移してください。`,
    '作った覚えがなければ、人や別の作業が作ったものかもしれないので、消さずにユーザーに確認してください。',
    ...stray.map(
      (path) =>
        `- ${path}\n  移す: mkdir -p '${join(main, '.claude', 'worktrees')}' && git worktree move '${path}' '${placed}'`,
    ),
  ].join('\n');
}
