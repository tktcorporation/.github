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
  /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:[^"\\\n]|\\[\s\S])*"|'(?:[^'\\\n]|\\[\s\S])*'|`(?:[^`\\]|\\[\s\S])*`|[\w$]+|[[\](){};]/gu;
/** 次の宣言や文の始まり。`;` を書かないファイルで、括弧の無い値の終わりになる */
const NEXT_STATEMENT = /^(?:export|import|const|let|var|function|class|type|interface|enum)$/u;
/** 行の頭から始まるブロックコメント。この中の古い宣言を、今の定数と取り違えないよう除く */
const BLOCK_COMMENT = /^[ \t]*\/\*[\s\S]*?\*\//gmu;
/** 大文字の定数の名前。型や関数の名前は拾わない */
const CONSTANT_NAME = /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*\b/gu;

/** TypeScript の定数が持つ文字列と、参照している定数の名前。値に並ぶ順に返す。値の括弧が閉じるか、括弧の外の `;` か次の宣言までを読む */
function readConstant(file: string, name: string): (Prose | string)[] {
  // 行の番号が変わらないよう、改行は残す
  const source = file.replace(BLOCK_COMMENT, (comment) => comment.replace(/[^\n]/gu, ' '));
  const declared = new RegExp(`^(?:export )?const ${name}\\b[^=]*=`, 'mu').exec(source);
  const items: (Prose | string)[] = [];
  if (!declared) return items;
  let depth = 0;
  TOKEN.lastIndex = declared.index + declared[0].length;
  for (let token = TOKEN.exec(source); token; token = TOKEN.exec(source)) {
    const [text] = token;
    if (depth === 0 && NEXT_STATEMENT.test(text)) break;
    const code = text.startsWith('`')
      ? [...text.matchAll(/\$\{([^}]*)\}/gu)].map((inserted) => inserted[1]).join(' ')
      : /^[\w$]/u.test(text)
        ? text
        : '';
    if (/^["'`]/u.test(text))
      items.push({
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
    items.push(...(code.match(CONSTANT_NAME) ?? []));
    if (depth === 0 && /^[\])};]$/u.test(text)) break;
  }
  return items;
}

/**
 * 文書の文面と、検査できていない所の名前。文面を 1 つも読めなかった定数（Markdown なら `path`）と、文面が参照して
 * いるのに `constants` に無い定数を挙げる。検査する文面が黙って減らないよう、呼び出し側は `unread` を失敗にする。
 *
 * 定数は、参照先の文面をその位置に展開して読む。参照を外す・並べ替えるだけの変更も、文面の違いとして現れる。
 */
export function readProse(
  document: LegalDocument,
  source: string,
): { readonly prose: Prose[]; readonly unread: string[] } {
  if (!document.constants) {
    const prose = markdownProse(source);
    return { prose, unread: prose.length === 0 ? [document.path] : [] };
  }
  const constants = new Map(document.constants.map((name) => [name, readConstant(source, name)]));
  const expand = (name: string, within: readonly string[]): Prose[] =>
    within.includes(name)
      ? []
      : (constants.get(name) ?? []).flatMap((item) =>
          typeof item === 'string' ? expand(item, [...within, name]) : [item],
        );
  const all = [...constants];
  const empty = all.filter(([, items]) => items.length === 0).map(([name]) => name);
  const unlisted = all
    .flatMap(([, items]) => items)
    .filter((item): item is string => typeof item === 'string' && !constants.has(item));
  return {
    prose: all.flatMap(([name]) => expand(name, [])),
    unread: [...new Set([...empty, ...unlisted])],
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
  return [...new Set(sentences(head))].filter((sentence) => !known.has(sentence));
}

/** 比べるための文面。空白と行の折り返しだけの違いは残さない */
export const comparable = (prose: readonly Prose[]) =>
  normalized(prose.map(({ text }) => text).join('\n'));

/** 改訂日か版の正本のソースから、値を読む */
export const readRevision = (document: LegalDocument, source: string): string | undefined =>
  new RegExp(document.revision.pattern, 'u').exec(source)?.[1];

/** 文面を変えた日と比べられる形か */
export const startsWithDate = (revision: string) => /^\d{4}-\d{2}-\d{2}(?!\d)/u.test(revision);

/** 改訂日か版が、過去の値（`past`）より前へ戻っているか。版の競合を古い側で解消したときなどに起きる */
export const isRevisionReverted = (past: string, head: string): boolean =>
  startsWithDate(past) &&
  startsWithDate(head) &&
  head.localeCompare(past, 'en', { numeric: true }) < 0;

/**
 * 文面を変えたのに、改訂日や版が古いままか。base と日付が違えば、改訂日を動かしたとみなす。同じ日付のままなら、
 * その日までに今の文面があったか（`writtenBy`）で決める。版の枝番だけを上げても、画面に出る日付は古いまま残るため。
 * `everyChange` でない文書は、同じ日に出た改訂の上に重ねる変更なら、値を動かさなくてよい。
 */
export function isRevisionStale(
  document: LegalDocument,
  revision: { readonly base: string; readonly head: string },
  writtenBy: (day: string) => boolean,
): boolean {
  const { base, head } = revision;
  if (document.revision.everyChange === true && head === base) return true;
  const day = head.slice(0, 10);
  return startsWithDate(head) && day === base.slice(0, 10) && !writtenBy(day);
}
