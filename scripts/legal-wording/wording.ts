/**
 * 公開する法的文書の書き方の判定。書き方の方針は `.claude/skills/legal-doc-writing`。
 *
 * 落とすのは、意味を読まなくても決まる 2 つだけ。
 * - 実装の細部を指す語（保存の方式、コマンド名、記録の単位、日数）が文面に入っている
 * - 文面を変えたのに、画面に出る改訂日や版が古いまま
 *
 * 分類と目的で書けているか、約束を足しすぎていないかは、文の意味を読まないと決まらない。検査では落とさず、
 * CLI（`cli.ts`）が、足した文と確かめ方を示す。
 */
import type { LegalDocument } from './config.ts';

/** 公開ページに出る文面の 1 片（Markdown の 1 行、TypeScript の文字列 1 つ）と、ファイルの中の行 */
export type Prose = { readonly line: number; readonly text: string };

/** frontmatter は公開ページに出ないので除く */
function markdownProse(source: string): Prose[] {
  const lines = source.split(/\r?\n/u);
  const end = lines[0] === '---' ? lines.indexOf('---', 1) : -1;
  return lines
    .map((text, at) => ({ line: at + 1, text }))
    .filter((_, at) => at > end)
    .filter(({ text }) => text.trim() !== '');
}

const TOKEN =
  /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:[^"\\\n]|\\[\s\S])*"|'(?:[^'\\\n]|\\[\s\S])*'|`(?:[^`\\]|\\[\s\S])*`|[[\](){};]/gu;

/** TypeScript の定数が持つ文字列。値の括弧が閉じるか、括弧の外の `;` までを読む */
function constantProse(source: string, name: string): Prose[] | undefined {
  const declared = new RegExp(`^(?:export )?const ${name}\\b[^=]*=`, 'mu').exec(source);
  if (!declared) return undefined;
  const found: Prose[] = [];
  let depth = 0;
  TOKEN.lastIndex = declared.index + declared[0].length;
  for (let token = TOKEN.exec(source); token; token = TOKEN.exec(source)) {
    const [text] = token;
    if (/^["'`]/u.test(text))
      found.push({
        line: source.slice(0, token.index).split('\n').length,
        text: text
          .slice(1, -1)
          .replace(/\$\{[^}]*\}/gu, ' ')
          .replace(/\\([\s\S])/gu, (_, escaped: string) =>
            /[nrt\n]/u.test(escaped) ? ' ' : escaped,
          ),
      });
    else if (/^[[({]$/u.test(text)) depth += 1;
    else if (/^[\])}]$/u.test(text)) depth -= 1;
    if (depth === 0 && /^[\])};]$/u.test(text)) break;
  }
  return found;
}

/**
 * 文書の文面と、文面を読めなかった定数（Markdown なら `path`）。検査する文面が黙って空にならないよう、
 * 呼び出し側は `unread` を失敗にする。
 */
export function readProse(
  document: LegalDocument,
  source: string,
): { readonly prose: Prose[]; readonly unread: string[] } {
  const parts = document.constants
    ? document.constants.map((name) => ({ name, prose: constantProse(source, name) ?? [] }))
    : [{ name: document.path, prose: markdownProse(source) }];
  return {
    prose: parts.flatMap(({ prose }) => prose),
    unread: parts.filter(({ prose }) => prose.length === 0).map(({ name }) => name),
  };
}

type WordingRule = {
  readonly name: string;
  readonly pattern: RegExp;
  readonly durationsOnly?: true;
};

/**
 * 実装を替えると嘘になる語。「API」「Cookie」のように、利用者への説明や他社の規約名にも普通に出る語は入れない。
 */
const WORDING_RULES: readonly WordingRule[] = [
  {
    name: '保存や通信の方式の名前',
    pattern:
      /(?<![\w-])(?:httpOnly|localStorage|sessionStorage|D1|KV|Durable Objects?|OAuth|CSRF|Webhooks?|SQL)(?![\w-])|トークン|ハッシュ(?!タグ)|データベース|テーブル|キャッシュ(?!レス|バック)|クエリ|(?<![\w-])(?:tokens?|databases?|hash(?:es|ed)?|cached?)(?![\w-])/giu,
  },
  {
    name: 'コードの書き方・コマンド名・内部の名前',
    pattern:
      /`[^`\n]+`|(?<![\w/:.)-])\/[a-z][a-z-]+(?![\w/.-])|(?<![\w/.-])[a-z]+(?:_[a-z0-9]+)+/gu,
  },
  {
    name: '記録や操作の単位',
    pattern:
      /(?:ブラウザー?|端末|デバイス|タブ|セッション|ページ|ボタン|画面|操作)(?:ごと|毎|単位)|(?<![\w-])(?:per[ -]|each )(?:browser|device|tab|session|page|button|screen|action)(?![\w-])/giu,
  },
  {
    name: '期間の数字',
    durationsOnly: true,
    pattern:
      /[0-9０-９]+\s*(?:秒|分|時間|日|週間|[かヶカケヵ箇]月|年)(?!法)|(?<![\w-])[0-9]+[ -](?:second|minute|hour|day|week|month|year)s?(?! (?:old|of age))(?![\w-])/giu,
  },
];

export type WordingProblem = {
  readonly line: number;
  readonly rule: string;
  readonly text: string;
};

/** 日付（施行日など）。期間ではないので、期間の規則に掛けない */
const CALENDAR_DATE =
  /(?:[0-9０-９]{4}|(?:令和|平成)\s*(?:元|[0-9０-９]{1,2}))\s*年(?:\s*[0-9０-９]{1,2}\s*月(?:\s*[0-9０-９]{1,2}\s*日)?)?|[0-9０-９]{1,2}\s*月\s*[0-9０-９]{1,2}\s*日/gu;
/** リンク先、値の差し込み、メールアドレス。文面ではない */
const NOT_PROSE =
  /\]\([^)\s]*\)|\{\{?\w+\}?\}|https?:\/\/[\x21-\x7e]+|[\w.+-]+@[\w-]+(?:\.[\w-]+)+/gu;

export function findWordingProblems(
  document: Pick<LegalDocument, 'forbidsDurations' | 'exemptions'>,
  prose: readonly Prose[],
): WordingProblem[] {
  const rules = WORDING_RULES.filter((rule) => !rule.durationsOnly || document.forbidsDurations);
  return prose.flatMap(({ line, text }) => {
    const checked = (document.exemptions ?? [])
      .reduce((left, exemption) => left.replaceAll(exemption.text, ' '), text)
      .replace(NOT_PROSE, ' ')
      .replace(CALENDAR_DATE, ' ');
    return rules.flatMap((rule) =>
      [...checked.matchAll(rule.pattern)].map((match) => ({
        line,
        rule: rule.name,
        text: match[0],
      })),
    );
  });
}

const normalized = (text: string) => text.replace(/\s+/gu, ' ').trim();

/** 公開ページに出る文を、文書の順に返す。1 片の中を句点で区切る */
const sentences = (prose: readonly Prose[]) =>
  prose
    .flatMap(({ text }) => text.split(/(?<=。)|(?<=[.!?])\s+(?=[A-Z])/u))
    .map(normalized)
    .filter((sentence) => /[\p{L}\p{N}]/u.test(sentence));

/** head にあって base に無い文。語を足しただけの文も、足した後の全文で返す */
export function addedSentences(base: readonly Prose[], head: readonly Prose[]): string[] {
  const known = new Set(sentences(base));
  return sentences(head).filter((sentence) => !known.has(sentence));
}

/** 比べるための文面。空白と行の折り返しだけの違いは残さない */
export const comparable = (prose: readonly Prose[]) =>
  normalized(prose.map(({ text }) => text).join('\n'));

/** 改訂日か版の正本のソースから、値を読む */
export const readRevision = (document: LegalDocument, source: string): string | undefined =>
  new RegExp(document.revision.pattern, 'u').exec(source)?.[1];

/** 文面を変えた日と比べられる形か */
export const startsWithDate = (revision: string) => /^\d{4}-\d{2}-\d{2}(?!\d)/u.test(revision);

/**
 * 文面を変えたのに、改訂日や版が古いままか。base から動かしていれば、マージまでに日が経っても問わない。
 * `everyChange` でない文書は、同じ日に出た改訂の上に重ねる変更なら、値が既にその日なので動かさなくてよい。
 */
export function isRevisionStale(
  document: LegalDocument,
  revision: { readonly base: string; readonly head: string; readonly changedOn: string },
): boolean {
  if (revision.head !== revision.base) return false;
  return document.revision.everyChange === true || revision.head < revision.changedOn;
}
