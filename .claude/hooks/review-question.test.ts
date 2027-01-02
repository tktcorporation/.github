import { describe, expect, test } from 'bun:test';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nameOnlyQuestion, validQuestion } from './review-question-fixture.ts';
import {
  QUESTION_FORMAT,
  parseReviewQuestion,
  questionDigest,
  renderQuestion,
  takeQuestionArg,
} from './review-question.ts';

const errorsOf = (input: unknown): string[] => {
  const result = parseReviewQuestion(input);
  return result.ok ? [] : result.errors;
};

describe('parseReviewQuestion', () => {
  test('項目が揃った記録を受理する', () => {
    expect(parseReviewQuestion(validQuestion)).toEqual({ ok: true, question: validQuestion });
  });

  test('進め方の名前だけを並べた質問は、足りない項目をすべて挙げて拒否する', () => {
    const errors = errorsOf(nameOnlyQuestion).join('\n');
    for (const field of [
      '記録.decision',
      '記録.purpose',
      'options[2].happens',
      'options[2].tradeoff',
    ])
      expect(errors).toContain(field);
  });

  test('表示する書き方の見本を、埋めずに渡しても通らない', () => {
    const sample = QUESTION_FORMAT.slice(0, QUESTION_FORMAT.indexOf('\n- '));
    expect(errorsOf(JSON.parse(sample))).not.toEqual([]);
  });

  test('案の数・名前の重複・案に無いおすすめを拒否する', () => {
    const [first, second] = validQuestion.options;
    expect(errorsOf({ ...validQuestion, options: [first] })).not.toEqual([]);
    expect(errorsOf({ ...validQuestion, options: [first, second, first] })).not.toEqual([]);
    const recommendation = { option: '別の案', reason: validQuestion.recommendation.reason };
    expect(errorsOf({ ...validQuestion, recommendation })).not.toEqual([]);
    for (const broken of [null, [], 'text', { ...validQuestion, options: ['案'] }])
      expect(errorsOf(broken)).not.toEqual([]);
  });
});

test('質問文は決めることで始まり、選ぶと起きることを案ごとに示し、レビューの状況で終わる', () => {
  const lines = renderQuestion(validQuestion).split('\n');
  expect(lines[0]).toBe(`**決めること:** ${validQuestion.decision}`);
  expect(lines).toContain(
    '1. **公開して測る（おすすめ）:** 最後の確認レビューを 1 回だけ行い、PR を出します。 失うこと・残る危険: 誤りが残っていれば、測り直しになります。',
  );
  expect(lines.at(-1)).toBe(`**レビューの状況:** ${validQuestion.review}`);
});

test('takeQuestionArg は、フラグを除いた残りの引数と記録の指紋を返す', async () => {
  const path = join(await mkdtemp(join(tmpdir(), 'review-question-')), 'question.json');
  await writeFile(path, JSON.stringify(validQuestion, null, 2));
  expect(await takeQuestionArg(['--question', path, 'メモ'])).toEqual({
    ok: true,
    digest: questionDigest(validQuestion),
    rest: ['メモ'],
  });
  expect(await takeQuestionArg(['メモ'])).toEqual({ ok: true, digest: null, rest: ['メモ'] });
  expect(await takeQuestionArg(['--question'])).toMatchObject({ ok: false });
  expect(await takeQuestionArg(['--question', `${path}.missing`])).toMatchObject({ ok: false });
});
