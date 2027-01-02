#!/usr/bin/env bun
import { $ } from 'bun';
import { readFile } from 'node:fs/promises';
import { hookCommand, originRepository, workingTree } from './hook-utils.ts';
import { formatIsoUtc, nowMs } from './iso-time.ts';
import { appendAttestation, branchName, readAttestations, roundSummary } from './pr-review-gate.ts';
import { createReviewEvidence, parseRoundArgs, writeReviewEvidence } from './review-evidence.ts';
import { appendEntry, readEntries, readRecordedEntries, reviewTargetSha } from './review-count.ts';
import { deliberationErrorText, takeDeliberationArg } from './deliberation.ts';
import { QUESTION_FORMAT, questionErrorText, takeQuestionArg } from './review-question.ts';
import {
  ASKED,
  CHECKPOINT_INTERVAL,
  LONG_REVIEW_ROUNDS,
  MIN_NOTE_LENGTH,
  assertNever,
  convergenceReason,
  isRoundFlag,
  reviewerLabel,
  judgeCheckpoint,
  judgeRound,
  roundFromFlags,
  formatEntries,
  roundsOf,
} from './review-policy.ts';
import type { CheckpointReason, CheckpointRejection, DueState, Entry } from './review-policy.ts';

// 対象は実行したディレクトリのチェックアウト。サブモジュールや worktree で作業しているときは、
// そのディレクトリからこのスクリプトを（絶対パスで）実行する。
const command = hookCommand('record-pr-review.ts');
const usage =
  '使い方:\n' +
  `  ラウンドの記録: ${command} <このラウンドの指摘件数> [codex] [accepted]\n` +
  `  ユーザーに聞いた記録: ${command} checkpoint ${ASKED} --question <質問の記録> [--deliberation <見直しの記録>] "<メモ>"\n` +
  '  停滞・長期化のときは --deliberation が要る（.claude/skills/rethink-before-asking/SKILL.md）。\n' +
  'クラウド用証跡: ラウンド引数に --base <git-ref> --evidence <report-path> を追加。レポート全文と HEAD/base/記録のハッシュを保存（自己申告）。\n' +
  '指摘に対応し終えたラウンドだけを記録する。指摘 0 件のラウンドは 0 を渡す。\n' +
  'レビューは、変更を書いた文脈を持たないサブエージェントか codex review で行い、codex review なら\n' +
  'codex を渡す。記録は自己申告であり、hook は実行の有無を検証しない。虚偽の記録は\n' +
  '.claude/rules/agent-work-discipline.md のツール結果の捏造にあたる。\n' +
  'ユーザーが残る指摘を受け入れて途中収束させる場合は accepted も渡す（このときは\n' +
  '実際の指摘件数をそのまま記録し、0 だと偽らない）。\n' +
  '対象はレビューを終えて修正をコミットした後の HEAD。未コミットの変更が残る状態で記録しない。\n' +
  `${CHECKPOINT_INTERVAL} ラウンド続けて収束しなければ、止まってユーザーに意見を聞く。答えを得た記録があるまで、次のラウンドを記録できない。\n` +
  `停滞したとき、またはラウンドが ${LONG_REVIEW_ROUNDS} に達したときは、聞く前に見直し（rethink-before-asking）を済ませる。`;

const askGuide =
  'ここで止まり、ユーザーに意見を聞いてください。\n' +
  `1. 質問の記録を、リポジトリの外の JSON ファイルに書く。\n${QUESTION_FORMAT}\n` +
  '   PR を出す案は、最後の確認レビューを 1 回だけ行い、残る指摘を受け入れて PR にする案とする。\n' +
  `2. ${hookCommand('review-question.ts')} render <質問の記録> で検査し、出力された文をそのまま送る。別のセッションが取り次ぐときも、目的や選択肢の説明を削らずに渡す。\n` +
  '答えが来るまで、次のレビュー・修正・push・PR 作成へ進まないでください。';
const noteGuide = `メモ（${MIN_NOTE_LENGTH} 文字以上）には、ユーザーの答えをそのまま引用し、これからどう進めるかを書きます。`;
const deliberationGuide =
  '聞く前に .claude/skills/rethink-before-asking/SKILL.md の手順で見直し、outcome を ask にした記録を作り、その案を質問の options に使います。';
const trendText = (counts: number[]): string => counts.join(' → ');

function checkpointReasonText(reason: CheckpointReason, counts: number[]): string {
  switch (reason.kind) {
    case 'stalled':
      return `指摘件数が停滞している（${trendText(counts)}）`;
    case 'long':
      return `レビューが ${reason.totalRounds} ラウンドに及んでいる`;
    default:
      return assertNever(reason);
  }
}

function rejectionText(rejection: CheckpointRejection): string {
  switch (rejection.kind) {
    case 'not_due':
      return `まだユーザーに聞く回数ではありません（前に聞いてから ${rejection.counts.length} ラウンド。${CHECKPOINT_INTERVAL} ラウンドで聞きます）。`;
    case 'needs_question':
      return `質問の記録（--question <ファイル>）が要ります。\n${askGuide}`;
    case 'reused_question':
      return 'この質問の記録は前の振り返りで使っています。今の状況で聞き直し、その質問の記録を渡してください。';
    case 'needs_deliberation':
      return `${checkpointReasonText(rejection.reason, rejection.counts)}ので、見直しの記録（--deliberation <ファイル>）が要ります。${deliberationGuide}`;
    case 'must_ask':
      return '見直しの記録の結論が proceed（聞かずに進める）です。レビューが続いたときは、結論に関係なくユーザーに聞きます。outcome を ask にして聞き、答えを得てから記録してください。';
    case 'reused_deliberation':
      return 'この見直しの記録は前の振り返りで使っています。今の状況で見直し直し、新しい記録を渡してください。';
    case 'note_too_short':
      return `メモが短すぎます。${noteGuide}`;
    default:
      return assertNever(rejection);
  }
}

/** 止まる理由と、聞く前の見直しが要るときはその案内。 */
const pauseText = (state: DueState): string =>
  `レビューが ${state.totalRounds} ラウンド続いています（指摘件数の推移: ${trendText(state.counts)}）。\n` +
  (state.reason === null
    ? ''
    : `${checkpointReasonText(state.reason, state.counts)}ので、${deliberationGuide}\n`) +
  askGuide;

function blockedText(state: DueState, rerun: string): string {
  const deliberationArg = state.reason === null ? '' : '--deliberation <見直しの記録> ';
  return (
    `このラウンドの記録は保留しました。${pauseText(state)}\n` +
    '答えを得たら、次の順に実行します。\n' +
    `1. ${command} checkpoint ${ASKED} --question <質問の記録> ${deliberationArg}"<メモ>"\n   ${noteGuide}\n` +
    `2. ${rerun}`
  );
}

const [countArg, ...rawArgs] = process.argv.slice(2);

if (countArg === 'checkpoint') {
  const [mark, ...rest] = rawArgs;
  if (mark !== ASKED) {
    console.error(usage);
    process.exit(1);
  }
  const taken = await takeDeliberationArg(rest);
  if (!taken.ok) {
    console.error(deliberationErrorText(taken.errors));
    process.exit(1);
  }
  const asked = await takeQuestionArg(taken.rest);
  if (!asked.ok) {
    console.error(questionErrorText(asked.errors));
    process.exit(1);
  }
  const verdict = judgeCheckpoint(
    await readEntries(),
    asked.rest.join(' '),
    await reviewTargetSha(),
    { question: asked.digest, deliberation: taken.deliberation },
    await readRecordedEntries(),
  );
  if (verdict.kind === 'reject') {
    console.error(rejectionText(verdict.rejection));
    process.exit(1);
  }
  await appendEntry(verdict.entry);
  console.log('ユーザーに聞いたことを記録しました。次のラウンドから記録できます。');
  process.exit(0);
}

let parsedArgs: ReturnType<typeof parseRoundArgs>;
try {
  parsedArgs = parseRoundArgs(rawArgs);
} catch (error) {
  console.error(String(error));
  process.exit(1);
}
const { flags: flagArgs, baseRef, evidencePath } = parsedArgs;

if (countArg === undefined || !/^\d+$/.test(countArg) || !flagArgs.every(isRoundFlag)) {
  console.error(usage);
  process.exit(1);
}
// 追跡ファイルの変更だけを見る。レビュー対象は `git diff origin/<default-branch>...HEAD` で、
// 未追跡ファイルはそこに含まれないため、無関係な作業ファイルの存在では止めない。
const status = await $`git status --porcelain --untracked-files=no`.quiet().nothrow();
if (status.exitCode === 0 && status.text().trim()) {
  console.error(
    '追跡ファイルに未コミットの変更があります。レビュー対象は「レビューを終えて修正をコミットした後の HEAD」なので、先にコミットしてから記録してください。',
  );
  process.exit(1);
}
const round = roundFromFlags(Number(countArg), await reviewTargetSha(), flagArgs);
const verdict = judgeRound(await readEntries(), round);
if (verdict.kind === 'blocked') {
  const rerun = `${command} ${[countArg, ...flagArgs].join(' ')}`;
  console.error(blockedText(verdict.state, rerun));
  process.exit(1);
}
const entry: Entry = { kind: 'round', round };
// Validate the complete report and resolve its base before changing the rounds SSOT.
let evidence;
if (baseRef !== undefined && evidencePath !== undefined) {
  const base = await $`git rev-parse --verify ${`${baseRef}^{commit}`}`.quiet().nothrow();
  if (base.exitCode !== 0) {
    console.error('Cannot resolve review base commit.');
    process.exit(1);
  }
  try {
    evidence = createReviewEvidence({
      headSha: await reviewTargetSha(),
      baseRef,
      baseSha: base.text().trim(),
      reviewer: reviewerLabel(round.reviewer),
      reportText: await readFile(evidencePath, 'utf8'),
      // The rounds file keeps every record, including ones outside the review range; hash
      // the whole file as it will read after this append, as check-cloud-pr.ts does.
      roundsText: formatEntries([...(await readRecordedEntries()), entry]),
    });
  } catch (error) {
    console.error(String(error));
    process.exit(1);
  }
}
const rounds = roundsOf(verdict.entries);
const converged = verdict.convergence.kind === 'converged';
// 指摘があって収束しなかったラウンド（accepted で収束したものを除く）は、HEAD の証跡と、このブランチ（detached HEAD ならこのチェックアウト）で
// 記録した証跡のうち HEAD の祖先にあるものを取り消す。
// ラウンドは指摘を直してコミットした後に記録するので、指摘の見つかったコミットは HEAD ではなく
// その祖先にあることが多い。取り消しは SHA ごとなので、同じコミットを指す他のブランチの証跡も
// 無効になる。他のブランチだけで記録した証跡（積み重ねたブランチの土台や、default branch に
// 取り込まれたコミット）は、このブランチの指摘の対象とは限らないので取り消さない。
// 取り消したコミットは、そのコミットで収束を記録し直すまでゲートを通らない。
// 祖先かどうかを確かめられない（オブジェクトが無い等）ときは、取り消して警告する。
// ラウンドの記録より先に書くので、台帳への書き込みが失敗すればラウンドも記録されず、再実行で取り消し直せる。
// 指摘 0 件のラウンドは、収束の条件を満たさなくても指摘を示さないので取り消さない。
const tree = await workingTree();
const [origin, branch] = await Promise.all([originRepository(tree), branchName(tree)]);
const repo = origin ? `${origin.owner}/${origin.repo}`.toLowerCase() : null;
if (!converged && round.count > 0 && origin !== null && repo !== null) {
  const candidates = (await readAttestations()).filter(
    (entry) =>
      entry.repo === repo &&
      entry.host === origin.host &&
      // detached HEAD ではブランチで絞れないので、このチェックアウトで記録した証跡を候補にする。
      (entry.sha === round.sha ||
        (branch === null ? entry.checkout === tree : entry.branch === branch)),
  );
  const revoked = new Set<string>();
  for (const entry of candidates) {
    if (revoked.has(entry.sha)) continue;
    if (entry.sha !== round.sha) {
      const ancestor = await $`git -C ${tree} merge-base --is-ancestor ${entry.sha} ${round.sha}`
        .quiet()
        .nothrow();
      if (ancestor.exitCode === 1) continue;
      if (ancestor.exitCode !== 0)
        console.error(
          `${entry.sha} が HEAD の祖先か確かめられないため、念のため証跡を取り消します（git merge-base の終了コード ${ancestor.exitCode}）。`,
        );
    }
    revoked.add(entry.sha);
    await appendAttestation({
      sha: entry.sha,
      repo,
      host: origin.host,
      branch: branch ?? entry.branch,
      checkout: tree,
      rounds: rounds.map(roundSummary),
      accepted: false,
      at: formatIsoUtc(nowMs()),
      revoked: true,
    });
  }
  if (revoked.size > 0)
    console.log(
      `PR 作成ゲートの証跡を取り消しました（${[...revoked].join(', ')}）。指摘を直したコミットで収束を記録し直すまで、これらのコミットのまま PR は作れません。`,
    );
}
await appendEntry(entry);
// A failed sidecar write leaves the cloud gate closed: old evidence no longer matches rounds.
if (evidence) await writeReviewEvidence(evidence);
const state =
  verdict.convergence.kind === 'converged'
    ? 'PR 作成前レビューは収束。既存 PR の外部指摘後は、指摘の観測以降に 2 ラウンドのレビューが必要'
    : `未収束（${convergenceReason(verdict.convergence)}）`;
const flagText = flagArgs.map((flag) => `、${flag}`).join('');
console.log(`ラウンド ${rounds.length} を記録（指摘 ${countArg} 件${flagText}）。${state}。`);
// 収束した HEAD の SHA を PR 作成ゲートの証跡として台帳に残す（pr-review-gate.ts）。
if (converged) {
  if (origin === null || repo === null || branch === null) {
    console.log(
      `${repo === null ? 'origin から owner/repo を読み取れない' : 'detached HEAD である'}ため、PR 作成ゲートの証跡は書けませんでした。origin を設定し、ブランチをチェックアウトしてから記録し直してください。`,
    );
  } else {
    await appendAttestation({
      sha: round.sha,
      repo,
      host: origin.host,
      branch,
      checkout: tree,
      rounds: rounds.map(roundSummary),
      accepted: round.accepted,
      at: formatIsoUtc(nowMs()),
    });
    console.log(
      `PR 作成ゲートの証跡を記録（${repo}@${branch} ${round.sha}）。この SHA を push すれば PR を作成できます。`,
    );
  }
}
if (verdict.next.status === 'due' && !converged) console.log(pauseText(verdict.next));
