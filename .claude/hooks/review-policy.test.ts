import { describe, expect, test } from 'bun:test';
import {
  CHECKPOINT_INTERVAL,
  LONG_REVIEW_ROUNDS,
  checkpointState,
  formatEntries,
  isConverged,
  judgeCheckpoint,
  judgeConvergence,
  judgeRound,
  parseEntries,
  reviewerLabel,
  roundFromFlags,
} from './review-policy.ts';
import type { DeliberationRef, Entry, Round } from './review-policy.ts';

const sha = 'a'.repeat(40);
const head = 'b'.repeat(40);
const note = '3 ラウンドの指摘を示して聞き、「続けて」と答えを得たので、同じ方針で次へ進む。';
const roundOf = (count: number, overrides: Partial<Round> = {}): Round => ({
  count,
  sha,
  reviewer: 'codex',
  accepted: false,
  ...overrides,
});
const round = (count: number, accepted = false): Entry => ({
  kind: 'round',
  round: roundOf(count, { accepted }),
});
/** 質問の記録を添えた振り返りの判定。 */
const judgeAsked = (
  entries: Entry[],
  text = note,
  deliberation: DeliberationRef | null = null,
  history?: Entry[],
  question: string | null = 'abcdef0123456789',
) => judgeCheckpoint(entries, text, head, { question, deliberation }, history);
const questionMark = '[質問 abcdef0123456789]';
const rounds = (...counts: number[]): Entry[] => counts.map((count) => round(count));
const other = (count: number, accepted = false): Entry => ({
  kind: 'round',
  round: roundOf(count, { reviewer: 'other', accepted }),
});
const checkpoint: Entry = { kind: 'checkpoint', sha, note: '答えのメモ' };

describe('checkpointState', () => {
  test(`${CHECKPOINT_INTERVAL} ラウンドに満たなければ振り返りは要らない`, () => {
    expect(checkpointState(rounds(5, 8)).status).toBe('clear');
  });

  test('件数が最良値を更新していなければ停滞と判定する', () => {
    expect(checkpointState(rounds(5, 8, 6))).toMatchObject({
      status: 'due',
      reason: { kind: 'stalled' },
    });
    expect(checkpointState(rounds(3, 2, 2))).toMatchObject({ reason: { kind: 'stalled' } });
  });

  test('件数が下がり続けていても止まり、聞く前の見直しだけを省く', () => {
    expect(checkpointState(rounds(8, 6, 4))).toMatchObject({ status: 'due', reason: null });
  });

  test('停滞は直近の窓だけで判定する。窓より前の最良値は見ない', () => {
    expect(checkpointState(rounds(1, 9, 7, 5))).toMatchObject({ status: 'due', reason: null });
    expect(checkpointState(rounds(1, 9, 7, 8))).toMatchObject({ reason: { kind: 'stalled' } });
  });

  test('振り返りが複数あっても、窓は最後の振り返り以降だけを数える', () => {
    const entries = [
      ...rounds(9, 8, 7),
      checkpoint,
      ...rounds(6, 5, 4),
      checkpoint,
      ...rounds(9, 8),
    ];
    expect(checkpointState(entries)).toEqual({ status: 'clear', counts: [9, 8], totalRounds: 8 });
  });

  test('レビュアーの種類に関係なく、0 件か accepted のラウンドで収束したら窓を閉じる', () => {
    const closed = { status: 'clear', counts: [], totalRounds: 0 } as const;
    expect(checkpointState([...rounds(5, 3, 3), other(0)])).toEqual(closed);
    expect(checkpointState([...rounds(2, 2), other(2, true)])).toEqual(closed);
    expect(judgeRound([...rounds(5, 3, 3), other(0)], roundOf(1)).kind).toBe('record');
  });

  test('収束したラウンドより後のラウンドだけで、窓と総数を数え直す', () => {
    const converged = [round(3), round(1), round(0)];
    expect(checkpointState(converged)).toEqual({ status: 'clear', counts: [], totalRounds: 0 });
    const after = { kind: 'round', round: roundOf(2, { sha: head, reviewer: 'other' }) } as const;
    expect(checkpointState([...converged, after])).toEqual({
      status: 'clear',
      counts: [2],
      totalRounds: 1,
    });
  });

  test('収束より前の長いレビューは、収束後の長期化の判定に数えない', () => {
    const before = [...rounds(9, 7, 5), checkpoint, ...rounds(4, 3), round(0)];
    const state = checkpointState([...before, ...rounds(4, 3, 2)]);
    expect(state).toEqual({ status: 'due', counts: [4, 3, 2], totalRounds: 3, reason: null });
  });

  test('振り返りの記録以降のラウンドだけを窓として数える', () => {
    const state = checkpointState([...rounds(5, 8, 6), checkpoint, round(4)]);
    expect(state).toEqual({ status: 'clear', counts: [4], totalRounds: 4 });
  });

  test(`ラウンドが ${LONG_REVIEW_ROUNDS} に達したら、件数が下がっていても聞く前の見直しを必須にする`, () => {
    const state = checkpointState([...rounds(9, 7, 5), checkpoint, ...rounds(4, 3, 1)]);
    expect(state).toMatchObject({
      status: 'due',
      reason: { kind: 'long', totalRounds: LONG_REVIEW_ROUNDS },
    });
  });

  test('長期化と停滞が重なったら長期化を優先する', () => {
    const state = checkpointState([...rounds(9, 7, 5), checkpoint, ...rounds(4, 3, 3)]);
    expect(state).toMatchObject({ reason: { kind: 'long' } });
  });

  test(`ラウンドが ${LONG_REVIEW_ROUNDS} に満たない間は、下がっている限り聞く前の見直しを求めない`, () => {
    expect(checkpointState(rounds(9, 7, 5))).toMatchObject({ reason: null });
  });
});

describe('judgeConvergence', () => {
  const codexRounds = (...counts: number[]): Round[] => counts.map((count) => roundOf(count));

  test('ラウンドが 1 回だけなら、0 件でも収束しない', () => {
    expect(judgeConvergence(codexRounds(0), sha)).toEqual({ kind: 'too_few', missing: 1 });
  });

  test('2 ラウンドあり、最後が codex で現在の HEAD に対して 0 件なら収束する', () => {
    expect(judgeConvergence(codexRounds(3, 0), sha)).toEqual({ kind: 'converged' });
  });

  test('最後のラウンドが現在の HEAD と違えば、0 件でも収束しない', () => {
    expect(judgeConvergence(codexRounds(3, 0), head)).toEqual({ kind: 'stale_sha' });
  });

  test('codex を使わないラウンドだけでも、同じ条件で収束する', () => {
    const bySubagent = (count: number, over: Partial<Round> = {}): Round =>
      roundOf(count, { reviewer: 'other', ...over });
    expect(judgeConvergence([bySubagent(3), bySubagent(0)], sha)).toEqual({ kind: 'converged' });
    expect(judgeConvergence([bySubagent(3), bySubagent(2)], sha)).toEqual({
      kind: 'findings_left',
    });
    expect(judgeConvergence([bySubagent(3), bySubagent(2, { accepted: true })], sha)).toEqual({
      kind: 'converged',
    });
    expect(judgeConvergence([bySubagent(3), bySubagent(0)], head)).toEqual({ kind: 'stale_sha' });
  });

  test('指摘が残っていれば収束しない。accepted なら残っていても収束する', () => {
    expect(judgeConvergence(codexRounds(3, 2), sha)).toEqual({ kind: 'findings_left' });
    expect(judgeConvergence([roundOf(3), roundOf(2, { accepted: true })], sha)).toEqual({
      kind: 'converged',
    });
  });

  test('isConverged は収束の結果だけを返す', () => {
    expect(isConverged(codexRounds(3, 0), sha)).toBe(true);
    expect(isConverged(codexRounds(3, 2), sha)).toBe(false);
  });
});

describe('judgeRound', () => {
  test('件数が下がっていても、ユーザーに聞くまで、次のラウンドは記録できない', () => {
    const verdict = judgeRound(rounds(8, 6, 4), roundOf(3));
    expect(verdict).toEqual({
      kind: 'blocked',
      state: { status: 'due', counts: [8, 6, 4], totalRounds: 3, reason: null },
    });
  });

  test('窓が 2 ラウンドのうちは、3 ラウンド目を記録でき、追記後の状態で次の振り返りを予告する', () => {
    expect(judgeRound(rounds(8, 6), roundOf(4))).toMatchObject({
      kind: 'record',
      next: { status: 'due', counts: [8, 6, 4], totalRounds: 3, reason: null },
    });
  });

  test('収束した後の新しい SHA へのラウンドは、収束前のラウンドで振り返りに掛からない', () => {
    const entries = [round(3), round(1), round(0)];
    expect(
      isConverged(
        entries.flatMap((e) => (e.kind === 'round' ? [e.round] : [])),
        sha,
      ),
    ).toBe(true);
    const verdict = judgeRound(entries, roundOf(2, { sha: head, reviewer: 'other' }));
    expect(verdict).toMatchObject({
      kind: 'record',
      next: { status: 'clear', counts: [2], totalRounds: 1 },
    });
  });

  test('0 件や accepted のラウンドも、ユーザーに聞くまで記録できない', () => {
    expect(judgeRound(rounds(3, 2, 1), roundOf(0)).kind).toBe('blocked');
    expect(judgeRound(rounds(2, 2, 2), roundOf(2, { accepted: true })).kind).toBe('blocked');
  });

  test('聞く回数にちょうど達したラウンドが 0 件なら、聞かずに収束する', () => {
    expect(judgeRound(rounds(3, 1), roundOf(0))).toMatchObject({
      kind: 'record',
      convergence: { kind: 'converged' },
    });
  });

  test('聞いた記録の後は、同じラウンドを記録でき、また間隔分のラウンドで止まる', () => {
    const asked = judgeAsked(rounds(8, 6, 4));
    if (asked.kind !== 'accept') throw new Error('聞いた記録が受理されなかった');
    expect(judgeRound(asked.entries, roundOf(3)).kind).toBe('record');
    expect(judgeRound([...asked.entries, ...rounds(3, 2, 1)], roundOf(1)).kind).toBe('blocked');
  });
});

describe('judgeCheckpoint', () => {
  test('聞く回数に達していなければ拒否する', () => {
    expect(judgeAsked(rounds(5, 8))).toMatchObject({
      kind: 'reject',
      rejection: { kind: 'not_due' },
    });
  });

  const ask = { outcome: 'ask', digest: '1111111111111111' } as const;
  const proceed = { outcome: 'proceed', digest: '2222222222222222' } as const;
  const long = [...rounds(9, 7, 5), checkpoint, ...rounds(4, 3, 1)];

  test('件数が下がっていれば、質問の記録だけで受理する', () => {
    expect(judgeAsked(rounds(8, 6, 4)).kind).toBe('accept');
    expect(judgeAsked(rounds(8, 6, 4), note, ask).kind).toBe('accept');
  });

  test('質問の記録が無ければ、件数が下がっていても受理しない', () => {
    for (const entries of [rounds(8, 6, 4), rounds(5, 8, 6), long]) {
      expect(judgeAsked(entries, note, ask, undefined, null)).toMatchObject({
        rejection: { kind: 'needs_question' },
      });
    }
  });

  test('前の振り返りで使った質問の記録は、範囲から外れた分も含めて使い回しとして拒否する', () => {
    const first = judgeAsked(rounds(8, 6, 4));
    if (first.kind !== 'accept') throw new Error('expected accept');
    const reused = { rejection: { kind: 'reused_question' } };
    expect(judgeAsked([...first.entries, ...rounds(3, 2, 1)], note, ask)).toMatchObject(reused);
    expect(judgeAsked(rounds(8, 6, 4), note, null, first.entries)).toMatchObject(reused);
  });

  test('停滞・長期化では、見直しの記録が無ければ受理しない', () => {
    expect(judgeAsked(rounds(5, 8, 6))).toMatchObject({
      rejection: { kind: 'needs_deliberation', reason: { kind: 'stalled' } },
    });
    expect(judgeAsked(long)).toMatchObject({
      rejection: { kind: 'needs_deliberation', reason: { kind: 'long' } },
    });
    expect(judgeAsked(rounds(5, 8, 6), note, ask).kind).toBe('accept');
    expect(judgeAsked(long, note, ask).kind).toBe('accept');
  });

  test('見直しの結論が「聞かずに進める」でも、ユーザーに聞かずに先へは進めない', () => {
    for (const entries of [rounds(8, 6, 4), rounds(5, 8, 6), long]) {
      expect(judgeAsked(entries, note, proceed)).toMatchObject({
        rejection: { kind: 'must_ask' },
      });
    }
  });

  test('記録の結論と指紋をメモの先頭に残し、同じ記録の使い回しを拒否する', () => {
    const first = judgeAsked(rounds(5, 8, 6), note, ask);
    if (first.kind !== 'accept') throw new Error('expected accept');
    expect(first.entry).toMatchObject({
      note: `[見直し ask ${ask.digest}] ${questionMark} ${note}`,
    });
    const parsed = parseEntries(formatEntries(first.entries));
    expect(parsed.at(-1)).toEqual(first.entry);
    const later = [...first.entries, ...rounds(7, 7, 7)];
    expect(judgeAsked(later, note, ask)).toMatchObject({
      rejection: { kind: 'reused_deliberation' },
    });
    expect(
      judgeAsked(
        later,
        note,
        { outcome: 'ask', digest: '3333333333333333' },
        undefined,
        '9999999999999999',
      ).kind,
    ).toBe('accept');
  });

  test('レビュー範囲から外れた振り返りで使った記録も、使い回しとして拒否する', () => {
    const first = judgeAsked(rounds(5, 8, 6), note, ask);
    if (first.kind !== 'accept') throw new Error('expected accept');
    // rebase などで前の振り返りが範囲から外れ、範囲内の記録には残っていない状況。
    const inRange = rounds(5, 8, 6);
    expect(judgeAsked(inRange, note, ask, first.entries)).toMatchObject({
      rejection: { kind: 'reused_deliberation' },
    });
    expect(judgeAsked(inRange, note, ask).kind).toBe('accept');
  });

  test('メモは 30 文字から受理し、29 文字は拒否する', () => {
    expect(judgeAsked(rounds(8, 6, 4), 'あ'.repeat(29))).toMatchObject({
      rejection: { kind: 'note_too_short' },
    });
    expect(judgeAsked(rounds(8, 6, 4), 'あ'.repeat(30)).kind).toBe('accept');
  });

  test('メモの前後の空白は取り除く', () => {
    const verdict = judgeAsked(rounds(8, 6, 4), `  ${note}\n`);
    expect(verdict).toMatchObject({ kind: 'accept' });
    if (verdict.kind === 'accept')
      expect(verdict.entries.at(-1)).toMatchObject({ note: `${questionMark} ${note}` });
  });

  test('受理した振り返りは、畳んだメモと HEAD の SHA を持つ', () => {
    const verdict = judgeAsked(rounds(8, 6, 4), `分類:\n${note}`);
    expect(verdict).toMatchObject({ kind: 'accept' });
    if (verdict.kind === 'accept') {
      expect(verdict.entries.at(-1)).toEqual({
        kind: 'checkpoint',
        sha: head,
        note: `${questionMark} 分類: ${note}`,
      });
    }
  });
});

describe('記録形式', () => {
  test('書き出した記録を読み戻すと同じ内容になる', () => {
    const entries: Entry[] = [
      round(5),
      { kind: 'round', round: roundOf(2, { reviewer: 'other', accepted: true }) },
      { kind: 'checkpoint', sha, note },
    ];
    expect(parseEntries(formatEntries(entries))).toEqual(entries);
  });

  test('メモの無い振り返り行も読める', () => {
    expect(parseEntries(`checkpoint asked ${sha}\n`)).toEqual([
      { kind: 'checkpoint', sha, note: '' },
    ]);
  });

  test('フラグは記録形式とラウンドの組み立てで同じ語彙を使う', () => {
    expect(roundFromFlags(2, sha, ['codex', 'accepted'])).toEqual(
      roundOf(2, { reviewer: 'codex', accepted: true }),
    );
    expect(parseEntries(`2 ${sha} codex accepted\n`)).toEqual([
      { kind: 'round', round: roundOf(2, { accepted: true }) },
    ]);
    expect(parseEntries(`2 ${sha} unknown\n`)).toEqual([]);
  });

  test('判定に使わないフラグの付いた行も、サブエージェントのラウンドとして数える', () => {
    const line = `1 ${sha} before-feedback\n0 ${sha} fallback\n`;
    expect(parseEntries(line)).toEqual([
      { kind: 'round', round: roundOf(1, { reviewer: 'other' }) },
      { kind: 'round', round: roundOf(0, { reviewer: 'other' }) },
    ]);
  });

  test('64 桁の SHA（SHA-256）の行も読める', () => {
    const long = 'c'.repeat(64);
    expect(parseEntries(`3 ${long} codex\ncheckpoint asked ${long} ${note}\n`)).toEqual([
      { kind: 'round', round: roundOf(3, { sha: long }) },
      { kind: 'checkpoint', sha: long, note },
    ]);
  });

  test('ユーザーに聞いた印の無い振り返りの行は、聞いた記録として数えない', () => {
    const line = (mark: string) => `checkpoint ${mark} ${sha} ${note}\n`;
    expect(parseEntries(line('continue') + line('replan') + line('skip'))).toEqual([]);
  });
});

describe('reviewerLabel', () => {
  test('証拠に残すレビュアー名は、codex とそれ以外で分かれる', () => {
    expect(reviewerLabel('codex')).toBe('self-declared codex');
    expect(reviewerLabel('other')).toBe('self-declared review');
  });
});
