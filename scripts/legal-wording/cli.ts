/**
 * 公開する法的文書の書き方の検査。対象は `.config/legal-wording.json`、判定は `wording.ts`。
 *
 *   node scripts/legal-wording/cli.ts           指摘があれば落とす（lint と CI 用）
 *   node scripts/legal-wording/cli.ts --staged  これからコミットする中身を検査する。合否は、コミットした後の CI と同じ。案内は、そのコミットで文を書いたときだけ出す（pre-commit 用）
 *   node scripts/legal-wording/cli.ts --guide   落とさず、案内だけを出す（エージェントのフック用。`hook.ts` が呼ぶ）
 *
 * base は、PR の base（CI では GITHUB_BASE_REF、手元では origin の default branch）と HEAD の分岐点。積み重ねた PR を
 * 手元で CI と同じに見るには、`GITHUB_BASE_REF=<下の PR のブランチ>` を付けて実行する。
 *
 * base から文面が変わっていれば、CI の外では、足した文と書き方の確かめ方も出す。書き方のスキルを読んでから
 * 文を書くまでに実装や文脈の要約が挟まると、書く時点で基準が文脈に残っていないため。lint とコミットでも出すのは、
 * リポジトリのフックを読み込まないセッションにも届かせるため。
 */
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { CONFIG_PATH, parseConfig, type LegalDocument } from './config.ts';
import {
  addedSentences,
  comparable,
  findWordingProblems,
  isRevisionReverted,
  isRevisionStale,
  readProse,
  readRevision,
  startsWithDate,
} from './wording.ts';

const SKILL = '.claude/skills/legal-doc-writing/SKILL.md';
const PRINCIPLES = 'docs/legal/policy-principles.md';
/** スキルのうち、文を書いた直後に要る節の見出し */
const CRITERIA_HEADING = '## 1 文ずつ確かめる';
const SHOWN_SENTENCES = 8;

const root = process.cwd();
const staged = process.argv.includes('--staged');
const guideOnly = process.argv.includes('--guide');

/** git に渡す環境変数。候補のコミットを読めるよう、`candidate` が足す */
const env: NodeJS.ProcessEnv = { ...process.env, TZ: 'UTC' };
function git(...args: string[]): string | undefined {
  const options = { cwd: root, encoding: 'utf8', env, maxBuffer: 64 * 1024 * 1024 } as const;
  const result = spawnSync('git', args, options);
  return result.status === 0 ? result.stdout : undefined;
}
function must(...args: string[]): string {
  const out = git(...args);
  if (out === undefined) throw new Error(`git ${args.join(' ')} に失敗しました`);
  return out.trim();
}

/**
 * 検査する中身を、これから作られるコミットの形にして返す。以降の判定はこのコミットだけを見るので、コミット前・
 * 手元の lint・CI で、マージの途中でも答えがずれない。リポジトリには何も残さない（object も index も一時の
 * ディレクトリに書く）。`--staged` なら index の中身、そうでなければ HEAD に作業ツリーの対象ファイルを重ねたもの。
 */
function candidate(): string {
  const parents = ['HEAD', 'MERGE_HEAD'].filter((ref) => git('rev-parse', '-q', '--verify', ref));
  const objects = resolve(root, must('rev-parse', '--git-path', 'objects'));
  const index = resolve(root, must('rev-parse', '--git-path', 'index'));
  const work = mkdtempSync(join(tmpdir(), 'legal-wording-'));
  process.on('exit', () => rmSync(work, { recursive: true, force: true }));
  const inherited = process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES;
  Object.assign(env, {
    GIT_INDEX_FILE: join(work, 'index'),
    GIT_OBJECT_DIRECTORY: work,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: inherited ? `${objects}:${inherited}` : objects,
    GIT_AUTHOR_NAME: 'legal-wording',
    GIT_AUTHOR_EMAIL: 'legal-wording@localhost',
    GIT_COMMITTER_NAME: 'legal-wording',
    GIT_COMMITTER_EMAIL: 'legal-wording@localhost',
  });
  if (staged) {
    if (existsSync(index)) copyFileSync(index, join(work, 'index'));
  } else {
    must('read-tree', parents[0] ?? '--empty');
    const { documents } = parseConfig(readFileSync(join(root, CONFIG_PATH), 'utf8'));
    const paths = documents.flatMap(({ path, revision }) => [path, revision.path]);
    must('add', '--force', '--', CONFIG_PATH, ...new Set(paths));
  }
  const from = parents.flatMap((ref) => ['-p', ref]);
  return must('commit-tree', must('write-tree'), ...from, '-m', 'candidate');
}
const target = candidate();

const shown = new Map<string, string | undefined>();
/** コミットにあるファイルの中身。文書ごとに同じファイルを何度も読むので、使い回す */
function show(ref: string, path: string): string | undefined {
  const at = `${ref}:${path}`;
  if (!shown.has(at)) shown.set(at, git('show', at));
  return shown.get(at);
}

/** 検査する中身 */
function read(path: string): string {
  const text = show(target, path);
  if (text === undefined) throw new Error(`${path} が検査する中身にありません`);
  return text;
}
const config = parseConfig(read(CONFIG_PATH));
env.TZ = config.timeZone;

/** 過去の版の文面と改訂日。文面を別の場所へ移した変更でも比べられるよう、その版の設定で読む */
function versionAt(ref: string, document: LegalDocument) {
  const past = show(ref, CONFIG_PATH);
  const then = past === undefined ? undefined : parseConfig(past).documents;
  const read = then?.find(({ name }) => name === document.name) ?? document;
  const { prose } = readProse(read, show(ref, read.path) ?? '');
  const revision = readRevision(read, show(ref, read.revision.path) ?? '');
  return prose.length === 0 ? undefined : { prose, revision };
}

/** 分岐点。CI で辿れないときは、改訂日の検査が黙って消えないように止める */
function mergeBase(): string | undefined {
  const required = process.env.GITHUB_BASE_REF;
  const origin = git('symbolic-ref', '--short', 'refs/remotes/origin/HEAD')?.trim();
  const candidates = required
    ? [`origin/${required}`]
    : [origin, 'origin/main', 'origin/master', 'main', 'master'];
  const found = candidates
    .map((ref) => (ref ? git('merge-base', ref, target)?.trim() : undefined))
    .find(Boolean);
  if (!found && required)
    throw new Error(`${required} との分岐点が見つかりません。base の履歴を取得してください`);
  return found;
}

/**
 * 今の文面になった日。画面のほかの文言と同じファイルに文面を持つことがあるので、ファイルではなく文面が変わった
 * コミットを探す。競合の解消や、読む定数を並べた設定の変更で変わることもあるので、どちらも含める。
 */
function changedOn(document: LegalDocument, head: string, base: string): string {
  const proseAt = (ref: string) => comparable(versionAt(ref, document)?.prose ?? []);
  const published = proseAt(base);
  /** base の側で改訂された文面を捨てたマージか。改訂していない base を取り込んだだけのマージは数えない */
  const discards = (from: readonly string[]) => {
    if (from.length < 2 || !from.some((ref) => proseAt(ref) === published)) return false;
    const fork = git('merge-base', ...from)?.trim();
    return !fork || proseAt(fork) !== published;
  };
  const format = ['--date=format-local:%Y-%m-%d', '--format=%ad %H %P'];
  const range = `${base}..${target}`;
  const paths = [document.path, CONFIG_PATH];
  const changed = must('log', '--full-history', ...format, range, '--', ...paths)
    .split('\n')
    .filter(Boolean)
    .map((line) => line.split(' '))
    .find(
      ([, sha = '', ...from]) =>
        proseAt(sha) === head && (from.every((ref) => proseAt(ref) !== head) || discards(from)),
    );
  if (!changed?.[0]) throw new Error(`${document.name}の文面を変えたコミットが見つかりません`);
  return changed[0];
}

/** スキルの節の本文。見出しが無ければ、スキルを読むよう案内する */
function criteria(): string {
  const path = join(root, SKILL);
  const text = existsSync(path) ? readFileSync(path, 'utf8') : '';
  const start = text.indexOf(`${CRITERIA_HEADING}\n`);
  if (start === -1) return `書き方は ${SKILL} に従ってください。`;
  const end = text.indexOf('\n## ', start + CRITERIA_HEADING.length);
  return text.slice(start, end === -1 ? undefined : end).trim();
}

const list = (items: readonly string[]) => items.map((item) => `- ${item}`).join('\n');

const base = mergeBase();
const problems: string[] = [];
const added: string[] = [];
/** 比べる文面が base に無かった文書 */
const uncompared: string[] = [];
/** 文面が、候補のコミットのどの親とも違うか */
let writtenByCommit = false;
const parents = git('rev-parse', `${target}^@`)?.split('\n').filter(Boolean) ?? [];

for (const document of config.documents) {
  const { prose: head, unread } = readProse(document, read(document.path));
  if (unread.length > 0)
    throw new Error(
      `${document.path} から${document.name}の文面（${unread.join('・')}）を読めません。文面を持つ定数は、参照先も含めて ${CONFIG_PATH} の constants に並べてください`,
    );
  const unchanged = (ref: string) =>
    comparable(versionAt(ref, document)?.prose ?? []) === comparable(head);
  if (!parents.some(unchanged)) writtenByCommit = true;
  for (const { line, rule, text } of findWordingProblems(document, head))
    problems.push(
      `${document.path}:${line} ${document.name}の「${text}」は${rule}です。分類と目的で書き、細部はヘルプや画面の説明に移してください`,
    );

  const { path, pattern, everyChange } = document.revision;
  const current = readRevision(document, read(path));
  if (current === undefined || (!everyChange && !startsWithDate(current))) {
    const expected = everyChange
      ? ''
      : '。YYYY-MM-DD で始まる値にするか、everyChange を付けてください';
    problems.push(`${path} から${document.name}の改訂日か版（${pattern}）を読めません${expected}`);
    continue;
  }

  const before = base === undefined ? undefined : versionAt(base, document);
  if (before === undefined) uncompared.push(document.name);
  if (base === undefined || before === undefined) continue;
  if (before.revision !== undefined && isRevisionReverted(before.revision, current)) {
    problems.push(
      `${document.name}の改訂日か版（${path}）が、${before.revision} から ${current} に戻っています。${before.revision} 以降の値にしてください`,
    );
    continue;
  }
  if (comparable(before.prose) === comparable(head)) continue;
  added.push(
    ...addedSentences(before.prose, head).map((sentence) => `${document.name}: ${sentence}`),
  );
  const day = changedOn(document, comparable(head), base);
  if (
    before.revision !== undefined &&
    isRevisionStale(document, { base: before.revision, head: current, changedOn: day })
  )
    problems.push(
      `${document.name}の文面を ${day} に変えましたが、${path} の改訂日か版は ${current} です。変えた日の日付にし、同じ日に既に改訂があれば後ろの番号（-v2 など）を上げてください`,
    );
}

const problemText =
  problems.length > 0
    ? `法的文書の書き方（${SKILL}）に外れています。CI でも落ちます:\n${list(problems)}\n法令やプラットフォームの求めで書く語句なら、${CONFIG_PATH} の exemptions に理由を付けて足してください`
    : undefined;
const rest = added.length - SHOWN_SENTENCES;
const addedText =
  added.length > 0
    ? [
        '法的文書の文面が base から変わっています。次の作業へ進む前に、足した文を下の基準で確かめて直してください。',
        `足した文・変えた文:\n${list(added.slice(0, SHOWN_SENTENCES))}${rest > 0 ? `\n- ほか ${rest} 文` : ''}`,
        criteria(),
        `段階と観点の定義は ${SKILL}、決定済みの扱いは ${PRINCIPLES} にあります。`,
      ].join('\n\n')
    : undefined;

if (guideOnly) {
  const guide = [problemText, addedText].filter(Boolean).join('\n\n');
  if (guide) console.log(guide);
} else {
  const quiet = staged && !writtenByCommit;
  if (addedText && !quiet && !process.env.CI) console.log(`${addedText}\n`);
  if (problemText) {
    console.error(`❌ ${problemText}`);
    process.exitCode = 1;
  } else if (!quiet && uncompared.length > 0) {
    console.log('✅ 法的文書に実装の細部はありません');
    console.warn(
      `⚠ 比べる元の文面が無いので、改訂日と足した文は確かめていません（${uncompared.join('・')}）`,
    );
  } else if (!quiet) {
    console.log('✅ 法的文書に実装の細部は無く、改訂日も文面に合っています');
  }
}
