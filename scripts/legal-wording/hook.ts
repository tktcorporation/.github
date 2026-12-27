#!/usr/bin/env bun
/**
 * 公開する法的文書の文面が変わった直後に、検査 CLI の案内（指摘・足した文・書き方の確かめ方）を文脈へ返す
 * PostToolUse フック。使うリポジトリは、`.claude/hooks/project/post-edit/` と `post-bash/` に、このファイルを
 * import するだけのスクリプトを置く。
 *
 * 文書は heredoc やスクリプトでも書き換わるので、ツールの種類や引数ではなく、文面が前に見たときから変わったかで
 * 判定する。文面と関係の無い文言が同じファイルにあっても、そちらの編集では何も出さない。
 */
import { $ } from 'bun';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { CONFIG_PATH, parseConfig } from './config.ts';
import { comparable, readProse } from './wording.ts';

/** 動かすのは、このフックの隣の CLI だけ。編集中の作業ツリーにあるコードは、読むだけで実行しない */
const CLI = join(import.meta.dir, 'cli.ts');

/** 今の文面の要約。設定か文面を読めないときは理由を返し、同じ失敗を 1 度だけ伝える */
function wordingDigest(tree: string): string {
  const read = (path: string) => readFileSync(join(tree, path), 'utf8');
  try {
    const hash = createHash('sha256');
    for (const document of parseConfig(read(CONFIG_PATH)).documents) {
      const { prose, unread } = readProse(document, read(document.path));
      // 行番号は除く。読めない所が残っている間、無関係な行の増減で同じ失敗を伝え直さないため
      const place = unread?.replace(/^\d+ 行目の |\(\d+:\d+\)/u, '') ?? '';
      hash.update(`${comparable(prose)}\0${place}\0`);
    }
    return hash.digest('hex');
  } catch (error) {
    return `読めません: ${error}`;
  }
}

/** 前に見た文面から変わっていれば、今の文面を記録して true を返す。記録は作業ツリーごとに持つ */
async function wordingChanged(tree: string, digest: string): Promise<boolean> {
  const at = await $`git -C ${tree} rev-parse --git-path claude/legal-wording-seen`.quiet();
  const record = resolve(tree, at.stdout.toString().trim());
  if (existsSync(record) && readFileSync(record, 'utf8') === digest) return false;
  mkdirSync(dirname(record), { recursive: true });
  writeFileSync(record, digest);
  return true;
}

const input: {
  cwd?: string;
  tool_input?: { file_path?: string; path?: string };
} | null = await Bun.stdin.json().catch(() => null);
const cwd = input?.cwd ?? process.cwd();
const edited = input?.tool_input?.file_path ?? input?.tool_input?.path;
const from = edited ? dirname(isAbsolute(edited) ? edited : resolve(cwd, edited)) : cwd;

const top = await $`git -C ${from} rev-parse --show-toplevel`.quiet().nothrow();
const tree = top.exitCode === 0 ? top.stdout.toString().trim() : undefined;
// 検査を入れていないリポジトリやブランチでは何もしない
if (
  tree &&
  existsSync(join(tree, CONFIG_PATH)) &&
  (await wordingChanged(tree, wordingDigest(tree)))
) {
  const run = await $`node ${CLI} --guide`.cwd(tree).quiet().nothrow();
  const additionalContext =
    run.exitCode === 0
      ? run.stdout.toString().trim()
      : `法的文書の検査（scripts/legal-wording/cli.ts）を実行できませんでした:\n${run.stderr.toString().trim()}`;
  if (additionalContext)
    console.log(
      JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext } }),
    );
}
