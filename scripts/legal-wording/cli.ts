/**
 * 公開する法的文書の書き方の検査。対象は `.config/legal-wording.json`、判定は `wording.ts`。
 *
 *   node scripts/legal-wording/cli.ts           指摘があれば落とす（lint と CI 用）
 *   node scripts/legal-wording/cli.ts --staged  これからコミットする中身を検査する。文面が HEAD と同じなら何も出さない（pre-commit 用）
 *   node scripts/legal-wording/cli.ts --guide   落とさず、案内だけを出す（エージェントのフック用。`hook.ts` が呼ぶ）
 *
 * base は、PR の base（CI では GITHUB_BASE_REF、手元では origin の default branch）と HEAD の分岐点。
 *
 * base から文面が変わっていれば、CI の外では、足した文と書き方の確かめ方も出す。書き方のスキルを読んでから
 * 文を書くまでに実装や文脈の要約が挟まると、書く時点で基準が文脈に残っていないため。lint とコミットでも出すのは、
 * リポジトリのフックを読み込まないセッションにも届かせるため。
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CONFIG_PATH, loadConfig, type LegalDocument } from './config.ts';
import {
  addedSentences,
  comparable,
  findWordingProblems,
  isRevisionStale,
  missingConstants,
  readProse,
  readRevision,
} from './wording.ts';

const SKILL = '.claude/skills/legal-doc-writing/SKILL.md';
const PRINCIPLES = 'docs/legal/policy-principles.md';
/** スキルのうち、文を書いた直後に要る節の見出し */
const CRITERIA_HEADING = '## 1 文ずつ確かめる';
const SHOWN_SENTENCES = 8;

const root = process.cwd();
const config = loadConfig(root);
if (!config) throw new Error(`${CONFIG_PATH} がありません。リポジトリの根で実行してください`);
const { timeZone, documents } = config;

const staged = process.argv.includes('--staged');
const guideOnly = process.argv.includes('--guide');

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
const proseAt = (ref: string, document: LegalDocument) => {
  const source = git('show', `${ref}:${document.path}`);
  return source === undefined ? undefined : readProse(document, source);
};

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

/** 文面のファイルを変えた日。未コミットの変更があれば今日、無ければ分岐点から後の最後のコミットの日 */
function changedOn(path: string, base: string): string {
  const compared = staged ? ['--cached'] : [];
  const dirty = git('diff', '--quiet', ...compared, 'HEAD', '--', path) === undefined;
  const range = ['-1', '--date=format-local:%Y-%m-%d', '--format=%ad', `${base}..HEAD`];
  const committed = dirty ? '' : git('log', ...range, '--', path)?.trim();
  return committed || new Intl.DateTimeFormat('sv-SE', { timeZone }).format();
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
let changedFromHead = false;

for (const document of documents) {
  const source = read(document.path);
  const missing = missingConstants(document, source);
  if (missing.length > 0)
    throw new Error(
      `${document.path} に ${missing.join('・')} がありません。文面を移したなら ${CONFIG_PATH} を直してください`,
    );
  const head = readProse(document, source) ?? [];
  if (staged && comparable(proseAt('HEAD', document) ?? []) !== comparable(head))
    changedFromHead = true;
  for (const { line, rule, text } of findWordingProblems(document, head))
    problems.push(
      `${document.path}:${line} ${document.name}の「${text}」は${rule}です。分類と目的で書き、細部はヘルプや画面の説明に移してください`,
    );

  const before = base === undefined ? undefined : proseAt(base, document);
  if (base === undefined || before === undefined || comparable(before) === comparable(head))
    continue;
  added.push(...addedSentences(before, head).map((sentence) => `${document.name}: ${sentence}`));
  const { path, pattern } = document.revision;
  const current = readRevision(document, read(path));
  const previous = readRevision(document, git('show', `${base}:${path}`) ?? '');
  if (current === undefined)
    problems.push(`${path} から${document.name}の改訂日か版（${pattern}）を読めません`);
  else if (
    previous !== undefined &&
    isRevisionStale(document, {
      base: previous,
      head: current,
      changedOn: changedOn(document.path, base),
    })
  )
    problems.push(
      `${document.name}の文面を変えましたが、${path} の改訂日か版が ${current} のままです。更新してください`,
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
  } else if (base === undefined) {
    console.log('✅ 法的文書に実装の細部はありません');
    console.warn('⚠ default branch との分岐点が無いので、改訂日と足した文は確かめていません');
  } else {
    console.log('✅ 法的文書に実装の細部は無く、改訂日も文面に合っています');
  }
}
