/**
 * レビューループの記録形式と、収束・振り返りの判定。副作用を持たない純粋なルールだけを置く。
 * ファイルの読み書きは review-count.ts、コマンドの入出力は record-pr-review.ts が担う。
 */

/**
 * ラウンドのレビュアー。codex は `codex review`、other はサブエージェントなど、それ以外のレビュアー。
 * どちらが担っても収束の条件は同じで、区別は記録を読み返すためだけに持つ。
 */
export type Reviewer = 'codex' | 'other';

export interface Round {
  /** レビュアーが挙げた指摘件数。accepted なラウンドでも実際の件数を残す（虚偽記録にしない）。 */
  count: number;
  /** このラウンドがレビューした HEAD の SHA。収束後に別のコミットが乗ったら無効にする。 */
  sha: string;
  reviewer: Reviewer;
  /**
   * 途中収束（直しても指摘の根本原因が変わらない）で、ユーザーが残る指摘を受け入れた
   * ラウンド。件数が 0 でなくても収束の対象になる。
   */
  accepted: boolean;
}

/** ラウンドの記録に付けられるフラグ。記録形式と CLI の引数は、どちらもこの配列から導く。 */
export const ROUND_FLAGS = ['codex', 'accepted'] as const;
export type RoundFlag = (typeof ROUND_FLAGS)[number];
export const isRoundFlag = (value: string): value is RoundFlag =>
  ROUND_FLAGS.some((flag) => flag === value);
export const roundFromFlags = (count: number, sha: string, flags: readonly RoundFlag[]): Round => ({
  count,
  sha,
  reviewer: flags.includes('codex') ? 'codex' : 'other',
  accepted: flags.includes('accepted'),
});
/** 各フラグが立つ条件。フラグを足すと、ここに対応を書かない限り型エラーになる。 */
const FLAG_IS_SET: Record<RoundFlag, (round: Round) => boolean> = {
  codex: (round) => round.reviewer === 'codex',
  accepted: (round) => round.accepted,
};
const flagsOf = (round: Round): RoundFlag[] =>
  ROUND_FLAGS.filter((flag) => FLAG_IS_SET[flag](round));

/** クラウド用の証拠（review-evidence.ts）に残すレビュアー名。どれも自己申告で、認証ではない。 */
const REVIEWER_LABELS: Record<Reviewer, string> = {
  codex: 'self-declared codex',
  other: 'self-declared review',
};
export const reviewerLabel = (reviewer: Reviewer): string => REVIEWER_LABELS[reviewer];

/** ユーザーに聞いて、進む方向の答えを得たという記録の印。自己申告で、hook は検証しない。 */
export const ASKED = 'asked';

export type Entry =
  | { kind: 'round'; round: Round }
  /** ユーザーに聞いて答えを得た振り返り。 */
  | { kind: 'checkpoint'; sha: string; note: string };

/** 記録がレビュー・振り返りの対象にした HEAD の SHA。 */
export const entrySha = (entry: Entry): string =>
  entry.kind === 'round' ? entry.round.sha : entry.sha;

/** reachable に含まれる SHA の記録だけを、順序を保って残す。 */
export const entriesWithin = (entries: Entry[], reachable: ReadonlySet<string>): Entry[] =>
  entries.filter((entry) => reachable.has(entrySha(entry)));

export const roundsOf = (entries: Entry[]): Round[] =>
  entries.flatMap((entry) => (entry.kind === 'round' ? [entry.round] : []));

// ---- 記録形式 -------------------------------------------------------------
// 1 行 1 件。ラウンドは "<件数> <sha> [codex] [accepted]"、
// 振り返りは "checkpoint asked <sha> <メモ>"（メモは省略されることがある）。

// SHA-1(40桁)・SHA-256(64桁)のどちらでも読めるようにする。
const SHA = '[0-9a-f]{40}|[0-9a-f]{64}';
/** 判定に使わないフラグ。書かれた記録のラウンドを数え落とさないよう、読むときだけ受け付けて捨てる。 */
const IGNORED_FLAGS = ['fallback', 'before-feedback'];
const ROUND_LINE = new RegExp(
  `^(\\d+)\\s+(${SHA})((?:\\s+(?:${[...ROUND_FLAGS, ...IGNORED_FLAGS].join('|')}))*)$`,
);
/** 印が asked でない振り返りの行は、ユーザーに聞いた記録ではないので読み飛ばす。 */
const CHECKPOINT_LINE = new RegExp(`^checkpoint\\s+${ASKED}\\s+(${SHA})(?:\\s+(.+))?$`);

function parseEntry(line: string): Entry | null {
  const text = line.trim();
  const round = text.match(ROUND_LINE);
  if (round) {
    const flags = round[3].trim().split(/\s+/).filter(isRoundFlag);
    return { kind: 'round', round: roundFromFlags(Number(round[1]), round[2], flags) };
  }
  const checkpoint = text.match(CHECKPOINT_LINE);
  return checkpoint ? { kind: 'checkpoint', sha: checkpoint[1], note: checkpoint[2] ?? '' } : null;
}

export const parseEntries = (text: string): Entry[] =>
  text
    .split('\n')
    .map(parseEntry)
    .filter((entry): entry is Entry => entry !== null);

/** メモは 1 行で持つ。改行や連続する空白は 1 つの空白に畳む。 */
export const normalizeNote = (note: string): string => note.replace(/\s+/g, ' ').trim();

function formatEntry(entry: Entry): string {
  if (entry.kind === 'checkpoint') {
    const note = normalizeNote(entry.note);
    const head = `checkpoint ${ASKED} ${entry.sha}`;
    return note ? `${head} ${note}` : head;
  }
  const flags = flagsOf(entry.round).join(' ');
  const head = `${entry.round.count} ${entry.round.sha}`;
  return flags ? `${head} ${flags}` : head;
}

export const formatEntries = (entries: Entry[]): string =>
  `${entries.map(formatEntry).join('\n')}\n`;

// ---- 収束 -----------------------------------------------------------------

/**
 * 収束には 2 ラウンド以上と、現在の HEAD に対する最後のラウンドの指摘 0 件が必要。
 * PR 作成前も外部レビューへの対応も同じ条件で、レビュアーの種類は問わない。
 *
 * accepted を認めるのは、途中収束（直しても指摘の根本原因が変わらない）をユーザーが受け入れた
 * 場合に、実際には指摘が残っているのに 0 件と偽って記録させないため。
 */
export const MIN_ROUNDS = 2;
export type Convergence =
  | { kind: 'converged' }
  | { kind: 'too_few'; missing: number }
  | { kind: 'findings_left' }
  | { kind: 'stale_sha' };
export function judgeConvergence(rounds: Round[], currentSha: string): Convergence {
  const last = rounds.at(-1);
  if (last === undefined || rounds.length < MIN_ROUNDS) {
    return { kind: 'too_few', missing: MIN_ROUNDS - rounds.length };
  }
  if (last.count !== 0 && !last.accepted) return { kind: 'findings_left' };
  if (last.sha !== currentSha) return { kind: 'stale_sha' };
  return { kind: 'converged' };
}
export const isConverged = (rounds: Round[], currentSha: string): boolean =>
  judgeConvergence(rounds, currentSha).kind === 'converged';

export function assertNever(value: never): never {
  throw new Error(`未対応の分岐です: ${JSON.stringify(value)}`);
}

/** 収束していない理由の文言。記録コマンドと PR 作成のゲートが同じ文言を出す。 */
export function convergenceReason(
  convergence: Exclude<Convergence, { kind: 'converged' }>,
): string {
  switch (convergence.kind) {
    case 'too_few':
      return `ラウンドが ${MIN_ROUNDS} 回に達していません（あと ${convergence.missing} ラウンド）`;
    case 'findings_left':
      return '最後のラウンドに指摘が残っています（ユーザーが受け入れた場合は accepted を付けて記録する）';
    case 'stale_sha':
      return '収束後に別のコミットが乗っています。現在の HEAD で最終レビューが必要です';
    default:
      return assertNever(convergence);
  }
}

// ---- 振り返り -------------------------------------------------------------

/**
 * 直近の振り返りから数えて、このラウンド数だけ収束しなかったら、止まってユーザーに意見を聞く。
 * 答えを得た記録があるまで、次のラウンドを記録させない。続けるか、出すか、方針を変えるかは
 * かかる時間と残る指摘の釣り合いで決まり、エージェントの判断に任せると何ラウンドも回り続けるため、
 * 件数が減っていても聞く。聞く間隔を変えるときは、この値だけを変える。
 */
export const CHECKPOINT_INTERVAL = 3;
/**
 * 直近の収束より後のラウンドがこの数に達したら、指摘件数の傾向に関係なく、ユーザーに
 * 聞く前の見直し（rethink-before-asking）を必須にする。件数は確率的に
 * 減ることがあり、レビューが長引いた事実そのものが、構造の見直しを促す十分な合図になる。
 * 振り返り間隔の整数倍にするので、この閾値に達した以降の振り返りは、すべて見直しが必須になる。
 */
export const LONG_REVIEW_ROUNDS = CHECKPOINT_INTERVAL * 2;
/** メモの最小文字数。ユーザーに聞いたことと、返ってきた答えを 1 文は書かせる。 */
export const MIN_NOTE_LENGTH = 30;

/** ユーザーに聞く前に、設計からの見直しが必要になる理由。 */
export type CheckpointReason = { kind: 'stalled' } | { kind: 'long'; totalRounds: number };

interface Progress {
  /** 直近の振り返り以降のラウンドの指摘件数。 */
  counts: number[];
  /** このブランチで直近の収束より後に記録したラウンドの総数。 */
  totalRounds: number;
}
export type ClearState = Progress & { status: 'clear' };
/** ユーザーに聞いた記録があるまで、次のラウンドを記録できない。 */
export type DueState = Progress & { status: 'due'; reason: CheckpointReason | null };
export type CheckpointState = ClearState | DueState;

/** 直近の窓で、最後の件数が窓内の最良値を更新していない。最後が 0 件か accepted なら停滞ではない。 */
function isStalled(recent: Round[]): boolean {
  const last = recent.at(-1);
  if (last === undefined || last.count === 0 || last.accepted) return false;
  return last.count >= Math.min(...recent.slice(0, -1).map((round) => round.count));
}

/** 末尾から checkpoint エントリを探す。`.claude/hooks/` は root tsconfig の対象外で、`findLastIndex` を解決できる保証が無い。 */
function lastCheckpointIndex(entries: Entry[]): number {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    if (entries[index].kind === 'checkpoint') return index;
  }
  return -1;
}

/**
 * 収束したラウンド（PR 作成ゲートの証跡を書いた時点）の直後の位置。無ければ 0。
 * ラウンドは記録した時点の HEAD をレビューするので、そこまでのラウンドで収束を判定する。
 */
function afterLastConvergence(entries: Entry[]): number {
  let boundary = 0;
  const rounds: Round[] = [];
  entries.forEach((entry, index) => {
    if (entry.kind !== 'round') return;
    rounds.push(entry.round);
    if (isConverged(rounds, entry.round.sha)) boundary = index + 1;
  });
  return boundary;
}

/**
 * 振り返りの窓とラウンドの総数は、直近の収束より後の記録だけで数える。
 * 記録ファイルは書き換えないので、外部指摘の履歴が保存した位置（pr-feedback-policy.ts）はずれない。
 */
export function checkpointState(allEntries: Entry[]): CheckpointState {
  const entries = allEntries.slice(afterLastConvergence(allEntries));
  const lastCheckpoint = lastCheckpointIndex(entries);
  const window = roundsOf(entries.slice(lastCheckpoint + 1));
  const counts = window.map((round) => round.count);
  const totalRounds = roundsOf(entries).length;
  if (window.length < CHECKPOINT_INTERVAL) return { status: 'clear', counts, totalRounds };
  // 長期化したレビューは、件数が停滞しているかに関係なく、聞く前の見直しを求める。
  const reason: CheckpointReason | null =
    totalRounds >= LONG_REVIEW_ROUNDS
      ? { kind: 'long', totalRounds }
      : isStalled(window.slice(-CHECKPOINT_INTERVAL))
        ? { kind: 'stalled' }
        : null;
  return { status: 'due', counts, totalRounds, reason };
}

// ---- 判定 -----------------------------------------------------------------

export type RoundVerdict =
  /** 記録してよい。entries は追記後の全記録、next は追記後の振り返りの状態。 */
  | { kind: 'record'; entries: Entry[]; convergence: Convergence; next: CheckpointState }
  /** ユーザーに聞いた記録があるまで記録できない。 */
  | { kind: 'blocked'; state: DueState };

/**
 * 聞く回数に達していたら、0 件や accepted のラウンドも含めて止める。0 件だけ通すと、止められた後の
 * ラウンドを記録せずに回し続け、0 件が出たところで聞かずに収束させられる。
 * ブロックしたラウンドは記録しないので、呼び出し側は聞いた後に同じラウンドを記録し直す。
 */
export function judgeRound(entries: Entry[], round: Round): RoundVerdict {
  const before = checkpointState(entries);
  if (before.status === 'due') return { kind: 'blocked', state: before };
  const appended: Entry[] = [...entries, { kind: 'round', round }];
  const convergence = judgeConvergence(roundsOf(appended), round.sha);
  return { kind: 'record', entries: appended, convergence, next: checkpointState(appended) };
}

export type CheckpointRejection =
  | { kind: 'not_due'; counts: number[] }
  /** 何を決めるか・選ぶと何が起きるかを書いた質問の記録が無い。 */
  | { kind: 'needs_question' }
  /** 前の振り返りで使った質問の記録を、もう一度使おうとした。 */
  | { kind: 'reused_question' }
  /** 停滞・長期化したときは、聞く前に見直しの記録が要る。 */
  | { kind: 'needs_deliberation'; reason: CheckpointReason; counts: number[] }
  /** 見直しの記録の結論が、ユーザーに聞かずに進める（proceed）になっている。 */
  | { kind: 'must_ask' }
  /** 前の振り返りで使った見直しの記録を、もう一度使おうとした。 */
  | { kind: 'reused_deliberation' }
  | { kind: 'note_too_short' };
export type CheckpointVerdict =
  /** entries は追記後の全記録、entry は追記した振り返り。 */
  | { kind: 'accept'; entries: Entry[]; entry: Entry }
  | { kind: 'reject'; rejection: CheckpointRejection };

/**
 * 見直しの記録（rethink-before-asking スキル、deliberation.ts が検査する）の結論。
 * ask はユーザーに聞く、proceed は推奨案で進めて報告する。記録が無い・検査に通らないときは null。
 */
export type DeliberationOutcome = 'ask' | 'proceed';

/** 検査を通った見直しの記録。digest は記録の指紋で、振り返りのメモの先頭に残す。 */
export interface DeliberationRef {
  outcome: DeliberationOutcome;
  digest: string;
}

export const deliberationTag = (ref: DeliberationRef): string =>
  `[見直し ${ref.outcome} ${ref.digest}]`;

/** 記録の指紋が、前の振り返り・相談のメモに残っているか。結論に関係なく、同じ記録は 1 回しか使えない。 */
export const usesDeliberation = (note: string, ref: DeliberationRef): boolean =>
  [...note.matchAll(/\[見直し (?:ask|proceed) ([0-9a-f]+)\]/gu)].some(
    (match) => match[1] === ref.digest,
  );

/** 検査を通った質問の記録（review-question.ts）の指紋を、振り返りのメモの先頭に残す印。 */
export const questionTag = (digest: string): string => `[質問 ${digest}]`;

/** 振り返りの記録に添える、検査を通った記録。 */
export interface AskEvidence {
  /** 質問の記録の指紋。無ければ null。 */
  question: string | null;
  deliberation?: DeliberationRef | null;
}

/**
 * レビューが続いたときに先へ進む記録は、ユーザーに聞いて答えを得たことだけを受理する。
 * 見直し（rethink-before-asking）の結論が「聞かずに進めてよい」でも、ここでは聞く。
 * 質問の記録は毎回求める。件数が減っているときの質問も、決めることと選んだ結果が無ければ答えられないため。
 * 停滞・長期化（reason あり）では、質問に出す案を作業側で見直してから聞くよう、見直しの記録も求める。
 */
export function judgeCheckpoint(
  entries: Entry[],
  note: string,
  sha: string,
  { question, deliberation = null }: AskEvidence,
  /** 使い回しを調べる記録。レビュー範囲で絞る前の全記録を渡す（rebase などで範囲から外れた振り返りも含める）。 */
  history: Entry[] = entries,
): CheckpointVerdict {
  const state = checkpointState(entries);
  if (state.status === 'clear') {
    return { kind: 'reject', rejection: { kind: 'not_due', counts: state.counts } };
  }
  const usedNotes = history.flatMap((entry) => (entry.kind === 'checkpoint' ? [entry.note] : []));
  if (state.reason !== null && deliberation === null) {
    return {
      kind: 'reject',
      rejection: { kind: 'needs_deliberation', reason: state.reason, counts: state.counts },
    };
  }
  if (deliberation !== null) {
    if (deliberation.outcome !== 'ask') return { kind: 'reject', rejection: { kind: 'must_ask' } };
    if (usedNotes.some((used) => usesDeliberation(used, deliberation))) {
      return { kind: 'reject', rejection: { kind: 'reused_deliberation' } };
    }
  }
  if (question === null) return { kind: 'reject', rejection: { kind: 'needs_question' } };
  const tag = questionTag(question);
  if (usedNotes.some((used) => used.includes(tag))) {
    return { kind: 'reject', rejection: { kind: 'reused_question' } };
  }
  const text = normalizeNote(note);
  if (text.length < MIN_NOTE_LENGTH) {
    return { kind: 'reject', rejection: { kind: 'note_too_short' } };
  }
  const tags = deliberation === null ? [tag] : [deliberationTag(deliberation), tag];
  const entry: Entry = { kind: 'checkpoint', sha, note: [...tags, text].join(' ') };
  return { kind: 'accept', entries: [...entries, entry], entry };
}
