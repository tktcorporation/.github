/**
 * 公開する法的文書の書き方の検査。対象は `.config/legal-wording.json`、判定は `wording.ts`。
 *
 *   node scripts/legal-wording/cli.ts           指摘があれば落とす（lint と CI 用）
 *   node scripts/legal-wording/cli.ts --staged  これからコミットする中身を検査する。文面が HEAD と同じなら何も出さない（pre-commit 用）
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
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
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

let timeZone = 'UTC';
function git(...args: string[]): string | undefined {
  const result = spawnSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, TZ: timeZone },
    maxBuffer: 64 * 1024 * 1024,
  });
  return result.status === 0 ? result.stdout : undefined;
}
/** 検査する中身 */
function read(path: string): string {
  if (!staged) return readFileSync(join(root, path), 'utf8');
  const text = git('show', `:${path}`);
  if (text === undefined) throw new Error(`${path} がコミットする中身にありません`);
  return text;
}
const config = parseConfig(read(CONFIG_PATH));
timeZone = config.timeZone;

/** 過去の版の文面と改訂日。文面を別の場所へ移した変更でも比べられるよう、その版の設定で読む */
function versionAt(ref: string, document: LegalDocument) {
  const past = git('show', `${ref}:${CONFIG_PATH}`);
  const then = past === undefined ? undefined : parseConfig(past).documents;
  const read = then?.find(({ name }) => name === document.name) ?? document;
  const { prose } = readProse(read, git('show', `${ref}:${read.path}`) ?? '');
  const revision = readRevision(read, git('show', `${ref}:${read.revision.path}`) ?? '');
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
    .map((ref) => (ref ? git('merge-base', ref, 'HEAD')?.trim() : undefined))
    .find(Boolean);
  if (!found && required)
    throw new Error(`${required} との分岐点が見つかりません。base の履歴を取得してください`);
  return found;
}

const DAY = '--date=format-local:%Y-%m-%d';
/**
 * 文面を変えた日。HEAD と違えば今日、同じなら、分岐点から後で文面を変えた最後のコミットの日。
 * 画面のほかの文言と同じファイルに文面を持つことがあるので、ファイルではなく文面が変わったコミットを探す。
 */
function changedOn(document: LegalDocument, head: string, base: string): string {
  const textAt = (ref: string) => comparable(versionAt(ref, document)?.prose ?? []);
  if (textAt('HEAD') !== head) return new Intl.DateTimeFormat('sv-SE', { timeZone }).format();
  const range = `${base}..HEAD`;
  const commits = git('log', '--no-merges', DAY, '--format=%H %ad', range, '--', document.path);
  const changed = commits
    ?.split('\n')
    .filter(Boolean)
    .map((line) => line.split(' '))
    .find(([sha]) => textAt(`${sha}`) !== textAt(`${sha}^`));
  // どのコミットでもなければ、マージの解消で変わっている
  return changed?.[1] ?? git('log', '-1', DAY, '--format=%ad')?.trim() ?? '';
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
let changedFromHead = false;

for (const document of config.documents) {
  const { prose: head, unread } = readProse(document, read(document.path));
  if (unread.length > 0)
    throw new Error(
      `${document.path} から${document.name}の文面（${unread.join('・')}）を読めません。文面を持つ定数は、参照先も含めて ${CONFIG_PATH} の constants に並べてください`,
    );
  if (staged && comparable(versionAt('HEAD', document)?.prose ?? []) !== comparable(head))
    changedFromHead = true;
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
  // 取り込み中のマージの相手。相手の側で足された文と改訂は、この変更のものに数えない
  const merging = versionAt('MERGE_HEAD', document);
  const past = [before, merging].filter((version) => version !== undefined);
  const newer = past.find(({ revision }) => revision && isRevisionReverted(revision, current));
  if (newer) {
    problems.push(
      `${document.name}の改訂日か版（${path}）が、${newer.revision} から ${current} に戻っています。${newer.revision} 以降の値にしてください`,
    );
    continue;
  }
  const same = past.some(({ prose }) => comparable(prose) === comparable(head));
  if (base === undefined || before === undefined || same) continue;
  const known = [...before.prose, ...(merging?.prose ?? [])];
  added.push(...addedSentences(known, head).map((sentence) => `${document.name}: ${sentence}`));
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
} else if (!staged || changedFromHead) {
  if (addedText && !process.env.CI) console.log(`${addedText}\n`);
  if (problemText) {
    console.error(`❌ ${problemText}`);
    process.exitCode = 1;
  } else if (uncompared.length > 0) {
    console.log('✅ 法的文書に実装の細部はありません');
    console.warn(
      `⚠ 比べる元の文面が無いので、改訂日と足した文は確かめていません（${uncompared.join('・')}）`,
    );
  } else {
    console.log('✅ 法的文書に実装の細部は無く、改訂日も文面に合っています');
  }
}
