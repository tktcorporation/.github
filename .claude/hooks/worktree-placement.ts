/**
 * worktree が `.claude/worktrees/` の外に作られていないかを、コマンドの字面ではなく git の状態で確かめる。
 *
 * pre-bash-guard の字面検査は、bash とパーサーの読みが食い違う書き方（コメントに見える CR、行継続、
 * 空のバッククォート、ラッパーコマンドなど）で抜けうる。字面の検査は案内として残し、確認は実行結果の
 * `git worktree list` で取る。Bash の直前にそのコマンド（tool_use_id）ごとの一覧を記録し、直後の一覧と比べて、
 * そのコマンドの間に増えた worktree だけを見る。コマンドの合間に人や別の道具が作った worktree は対象にしない。
 *
 * 知らせるのは `worktree` を含むコマンドの後だけにする。長いコマンドの間に herdr や Codex アプリなど人の道具が
 * 作った worktree で、関係のない作業を止めないため。tool_use_id を渡さないエージェント（Cursor など）では何もしない。
 *
 * 見逃しうるもの: エイリアスなど `worktree` を含まない書き方で作ったもの。並行する Bash の間に別のコマンドが
 * 作ったものは、作った覚えがなければ人に確かめるよう案内する。
 */
import { realpathSync } from 'node:fs';
import { mkdir, readFile, readdir, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { $ } from 'bun';
import { gitCommonDir, isRecord } from './hook-utils.ts';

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


/** 使われなかった記録（Bash が中断されて後のフックが走らなかったものなど）を消すまでの期間。 */
const SNAPSHOT_TTL_MS = 24 * 60 * 60 * 1000;

function toolUseKey(input: unknown): string | null {
  if (!isRecord(input)) return null;
  const key = input.tool_use_id;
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

/** このコマンドの後に知らせるか。コマンドが読めない入力では知らせる側に倒す。 */
function mayTouchWorktrees(input: unknown): boolean {
  const command = isRecord(input) && isRecord(input.tool_input) ? input.tool_input.command : undefined;
  return typeof command !== 'string' || command.includes('worktree');
}

async function snapshotPath(input: unknown): Promise<string | null> {
  const key = toolUseKey(input);
  if (key === null) return null;
  const common = await gitCommonDir(repositoryOf(input));
  return common === null ? null : join(common, 'claude-hooks', 'worktree-snapshot', `${key}.json`);
}

async function pruneOldSnapshots(directory: string): Promise<void> {
  const names = await readdir(directory).catch(() => [] as string[]);
  const now = Date.now();
  for (const name of names) {
    const path = join(directory, name);
    const info = await stat(path).catch(() => null);
    if (info !== null && now - info.mtimeMs > SNAPSHOT_TTL_MS) await unlink(path).catch(() => undefined);
  }
}

/** Bash の前に呼ぶ。`worktree` を含むコマンドなら、その直前の worktree の一覧を記録する。 */
export async function recordWorktreeSnapshot(input: unknown): Promise<void> {
  if (!mayTouchWorktrees(input)) return;
  const path = await snapshotPath(input);
  if (path === null) return;
  const worktrees = await listWorktrees(repositoryOf(input));
  if (worktrees === null) return;
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(worktrees));
  await pruneOldSnapshots(dirname(path));
}

async function takeSnapshot(path: string): Promise<string[] | null> {
  try {
    const value: unknown = JSON.parse(await readFile(path, 'utf8'));
    return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : null;
  } catch {
    return null;
  } finally {
    await unlink(path).catch(() => undefined);
  }
}

/**
 * Bash の後に呼ぶ。このコマンドの直前の記録より後に増えた worktree のうち、`.claude/worktrees/` の外にあるもの
 * （その下の別の worktree の中に入れ子で作ったものを含む）を返す。記録が無いか、`worktree` を含まないコマンドなら返さない。
 */
export async function strayWorktrees(input: unknown): Promise<{ main: string; stray: string[] } | null> {
  const path = await snapshotPath(input);
  if (path === null) return null;
  const before = await takeSnapshot(path);
  if (before === null || !mayTouchWorktrees(input)) return null;
  const worktrees = await listWorktrees(repositoryOf(input));
  const main = worktrees?.[0];
  if (worktrees === null || main === undefined) return null;
  const others = worktrees.slice(1);
  const stray = others.filter(
    (worktree) =>
      !before.includes(worktree) &&
      !isPlacedWorktree(
        worktree,
        main,
        others.filter((other) => other !== worktree),
      ),
  );
  return stray.length > 0 ? { main, stray } : null;
}

export function strayWorktreeMessage({ main, stray }: { main: string; stray: readonly string[] }): string {
  const placed = join(main, '.claude', 'worktrees', '<name>');
  return [
    `worktree が ${placed} の外に作られました。このコマンドで作ったものなら、${placed} へ移してください。`,
    '作った覚えがなければ、同時に動いていた人や別の作業が作ったものかもしれないので、消さずにユーザーに確認してください。',
    ...stray.map(
      (path) =>
        `- ${path}\n  移す: mkdir -p '${join(main, '.claude', 'worktrees')}' && git worktree move '${path}' '${placed}'`,
    ),
  ].join('\n');
}
