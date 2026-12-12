/**
 * worktree が `.claude/worktrees/<name>` の外に作られていないかを、コマンドの字面ではなく git の状態で確かめる。
 *
 * pre-bash-guard の字面検査は、bash とパーサーの読みが食い違う書き方（コメントに見える CR、行継続、
 * 空のバッククォート、ラッパーコマンドなど）で抜けうる。字面の検査は案内として残し、保証は実行結果の
 * `git worktree list` で取る（Bash の前にセッションごとの基準を記録し、後で増えた worktree を比べる）。
 * 基準より前からある worktree（人が作ったものなど）は対象にしない。
 */
import { realpathSync } from 'node:fs';
import { mkdir, readFile, readdir, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { $ } from 'bun';
import { gitCommonDir, isRecord } from './hook-utils.ts';

/** 古い基準ファイルを消すまでの期間。セッションの終わりは hook から分からないので、期間で片付ける。 */
const BASELINE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** `git worktree list --porcelain -z` の worktree の絶対パス。先頭が主チェックアウト。git の外なら null。 */
export async function listWorktrees(cwd: string): Promise<string[] | null> {
  const result = await $`git -C ${cwd} worktree list --porcelain -z`.quiet().nothrow();
  if (result.exitCode !== 0) return null;
  return result
    .text()
    .split('\0')
    .filter((field) => field.startsWith('worktree '))
    .map((field) => field.slice('worktree '.length));
}

function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** 主チェックアウト直下の `.claude/worktrees/<name>`（1 階層）にあるか。 */
export function isPlacedWorktree(path: string, mainCheckout: string): boolean {
  return dirname(realPath(path)) === join(realPath(mainCheckout), '.claude', 'worktrees');
}

function sessionKey(input: unknown): string | null {
  if (!isRecord(input)) return null;
  const key = input.session_id ?? input.conversation_id;
  return typeof key === 'string' && key ? key.replace(/[^A-Za-z0-9._-]/gu, '_') : null;
}

function cwdOf(input: unknown): string {
  return isRecord(input) && typeof input.cwd === 'string' && input.cwd ? input.cwd : process.cwd();
}

async function baselinePath(input: unknown): Promise<string | null> {
  const key = sessionKey(input);
  if (key === null) return null;
  const common = await gitCommonDir(cwdOf(input));
  return common === null ? null : join(common, 'claude-hooks', 'worktree-baseline', `${key}.json`);
}

async function readBaseline(path: string): Promise<string[] | null> {
  try {
    const value: unknown = JSON.parse(await readFile(path, 'utf8'));
    return Array.isArray(value) && value.every((entry) => typeof entry === 'string') ? value : null;
  } catch {
    return null;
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

/** セッションの基準がまだ無ければ、今ある worktree を基準として記録する（Bash の前に呼ぶ）。 */
export async function recordWorktreeBaseline(input: unknown): Promise<void> {
  const path = await baselinePath(input);
  if (path === null || (await readBaseline(path)) !== null) return;
  const worktrees = await listWorktrees(cwdOf(input));
  if (worktrees === null) return;
  await mkdir(dirname(path), { recursive: true });
  await pruneOldBaselines(dirname(path));
  await writeFile(path, JSON.stringify(worktrees));
}

/**
 * 基準より後に増えた worktree のうち、`.claude/worktrees/<name>` の外にあるもの。
 * 直すまで毎回返す（失敗したコマンドの後に作られたものも、次の Bash の後で見つかる）。
 */
export async function strayWorktrees(input: unknown): Promise<{ main: string; stray: string[] } | null> {
  const path = await baselinePath(input);
  if (path === null) return null;
  const baseline = await readBaseline(path);
  if (baseline === null) {
    await recordWorktreeBaseline(input);
    return null;
  }
  const worktrees = await listWorktrees(cwdOf(input));
  const main = worktrees?.[0];
  if (worktrees === null || main === undefined) return null;
  const known = new Set(baseline);
  const stray = worktrees.slice(1).filter((worktree) => !known.has(worktree) && !isPlacedWorktree(worktree, main));
  return stray.length > 0 ? { main, stray } : null;
}

export function strayWorktreeMessage({ main, stray }: { main: string; stray: readonly string[] }): string {
  const placed = join(main, '.claude', 'worktrees', '<name>');
  return [
    `worktree が ${placed} の外に作られています。次のどちらかで直してください（直すまで Bash のたびに知らせます）。`,
    ...stray.map(
      (path) => `- ${path}\n  移す: git worktree move '${path}' '${placed}'\n  消す: git worktree remove '${path}'`,
    ),
  ].join('\n');
}
