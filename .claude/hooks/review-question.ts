#!/usr/bin/env bun
/**
 * レビューが続いてユーザーに聞くときの、質問の記録を検査し、質問文を作る。
 *
 * レビューの回数と「続ける・出す・方針を変える」だけを並べた質問は、何を決めるのかと、選ぶと何が
 * 起きるのかが読み手に伝わらず、答えられない。その 2 つを項目として書かせ、質問文は記録から作る。
 * 中身が分かりやすいかは検査できないので、項目が埋まっているかだけを見る。
 *
 * 使い方:
 *   bun review-question.ts render <記録ファイル>   検査して、ユーザーに送る文を出力する
 */
import { createHash } from 'node:crypto';
import { MAX_OPTIONS, MIN_OPTIONS } from './deliberation.ts';
import { isObject, readJsonFile, takePathArg, textField } from './json-record.ts';

export interface QuestionOption {
  name: string;
  happens: string;
  tradeoff: string;
}

export interface ReviewQuestion {
  decision: string;
  purpose: string;
  options: QuestionOption[];
  recommendation: { option: string; reason: string };
  review: string;
}

/** 記録の書き方。止まったときに record-pr-review.ts が表示するので、書き方はここだけに置く。 */
export const QUESTION_FORMAT = `{
  "decision": "…",
  "purpose": "…",
  "options": [{ "name": "…", "happens": "…", "tradeoff": "…" }],
  "recommendation": { "option": "…", "reason": "…" },
  "review": "…"
}
- decision: 何を決めてほしいか。レビューの進め方でなく、元の依頼の言葉で書く
- purpose: それが何のためか。いま何が済み、何が残っているか
- options: ${MIN_OPTIONS}〜${MAX_OPTIONS} 個。name は進め方（続ける・出す・方針を変える）でなく、選んだ結果が分かる言葉、happens は選ぶと何が起きるか、tradeoff は失うこと・残る危険（利用者への影響を含む）
- recommendation: option はおすすめの案の name、reason はその理由
- review: 何ラウンド目か、指摘が何件ずつ出たか、直近の指摘の重さと、直したか残っているかを 1〜2 文で。残っている指摘は、その中身と直さない理由も書く`;

export type QuestionResult =
  | { ok: true; question: ReviewQuestion }
  | { ok: false; errors: string[] };

export function parseReviewQuestion(input: unknown): QuestionResult {
  if (!isObject(input))
    return { ok: false, errors: ['記録は JSON のオブジェクトで書いてください'] };
  const errors: string[] = [];
  const decision = textField(errors, input, 'decision', '記録');
  const purpose = textField(errors, input, 'purpose', '記録');
  const review = textField(errors, input, 'review', '記録');

  const options: QuestionOption[] = [];
  const rawOptions = Array.isArray(input.options) ? input.options : [];
  if (rawOptions.length < MIN_OPTIONS || rawOptions.length > MAX_OPTIONS)
    errors.push(`options は ${MIN_OPTIONS}〜${MAX_OPTIONS} 個の配列で書いてください`);
  rawOptions.forEach((raw: unknown, index) => {
    const where = `options[${index}]`;
    if (!isObject(raw)) {
      errors.push(`${where} はオブジェクトで書いてください`);
      return;
    }
    const name = typeof raw.name === 'string' ? raw.name.trim() : '';
    if (name === '') errors.push(`${where}.name を書いてください`);
    options.push({
      name,
      happens: textField(errors, raw, 'happens', where),
      tradeoff: textField(errors, raw, 'tradeoff', where),
    });
  });
  if (new Set(options.map((option) => option.name)).size !== options.length)
    errors.push('options の name が重複しています');

  const recommendation = { option: '', reason: '' };
  if (!isObject(input.recommendation)) {
    errors.push('recommendation はオブジェクトで書いてください');
  } else {
    const { option } = input.recommendation;
    recommendation.option = typeof option === 'string' ? option.trim() : '';
    recommendation.reason = textField(errors, input.recommendation, 'reason', 'recommendation');
    if (!options.some((candidate) => candidate.name === recommendation.option))
      errors.push('recommendation.option は options のどれかの name と同じにしてください');
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, question: { decision, purpose, options, recommendation, review } };
}

/** ユーザーに送る文。決めることを先頭に、レビューの状況を最後に置く。 */
export function renderQuestion(question: ReviewQuestion): string {
  const { decision, purpose, options, recommendation, review } = question;
  return [
    `**決めること:** ${decision}`,
    '',
    `**目的と今の状態:** ${purpose}`,
    '',
    ...options.map(
      ({ name, happens, tradeoff }, index) =>
        `${index + 1}. **${name}${name === recommendation.option ? '（おすすめ）' : ''}:** ${happens} 失うこと・残る危険: ${tradeoff}`,
    ),
    '',
    `**おすすめの理由:** ${recommendation.reason}`,
    '',
    `**レビューの状況:** ${review}`,
  ].join('\n');
}

/** 記録の指紋。振り返りのメモに残し、前の質問の記録を別の振り返りに使い回していないかを確かめる。 */
export const questionDigest = (question: ReviewQuestion): string =>
  createHash('sha256')
    .update(renderQuestion(question).replace(/\s+/gu, ' '))
    .digest('hex')
    .slice(0, 16);

export async function readReviewQuestion(path: string): Promise<QuestionResult> {
  const json = await readJsonFile(path);
  return json.ok ? parseReviewQuestion(json.value) : json;
}

export const QUESTION_FLAG = '--question';

/** 記録用の CLI の引数から `--question <ファイル>` を取り出して検査する。指定が無ければ digest は null。 */
export async function takeQuestionArg(
  args: string[],
): Promise<{ ok: true; digest: string | null; rest: string[] } | { ok: false; errors: string[] }> {
  const taken = takePathArg(args, QUESTION_FLAG);
  if (!taken.ok) return taken;
  if (taken.path === null) return { ok: true, digest: null, rest: taken.rest };
  const result = await readReviewQuestion(taken.path);
  if (!result.ok) return result;
  return { ok: true, digest: questionDigest(result.question), rest: taken.rest };
}

export const questionErrorText = (errors: string[]): string =>
  `質問の記録に足りないところがあります:\n- ${errors.join('\n- ')}\n記録の形:\n${QUESTION_FORMAT}`;

if (import.meta.main) {
  const [mode, path] = process.argv.slice(2);
  if (mode !== 'render' || path === undefined) {
    console.error(
      `使い方: bun review-question.ts render <記録ファイル>\n記録の形:\n${QUESTION_FORMAT}`,
    );
    process.exit(1);
  }
  const result = await readReviewQuestion(path);
  if (!result.ok) {
    console.error(questionErrorText(result.errors));
    process.exit(1);
  }
  console.log(renderQuestion(result.question));
}
