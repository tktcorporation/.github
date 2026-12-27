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
import { parse, type Expression, type Statement } from './vendor/babel-parser.js';

/** 公開ページに出る文面の 1 片（Markdown の 1 行、TypeScript の値 1 つ）と、ファイルの中の行 */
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

/** 文面を読めない理由。値の中の読めない書き方なら、その場所 */
class Unreadable extends Error {
  readonly reason: string | Expression;
  constructor(reason: string | Expression) {
    super('文面を読めません');
    this.reason = reason;
  }
}

/** 解析したファイル。1 つのファイルに複数の文書があっても、解析は 1 度で済ませる */
const parsed = new Map<string, Map<string, Expression>>();

/** ファイルの直下の `const` の、名前と値 */
function readConstants(path: string, source: string): Map<string, Expression> {
  const known = parsed.get(source);
  if (known) return known;
  const plugins = ['typescript', ...(/x$/u.test(path) ? ['jsx'] : [])];
  let body: readonly Statement[];
  try {
    ({ body } = parse(source, { sourceType: 'module', plugins }).program);
  } catch (error) {
    throw new Unreadable(`構文の誤り: ${error instanceof Error ? error.message : String(error)}`);
  }
  const constants = new Map(
    body
      .map((statement) => statement.declaration ?? statement)
      .filter(({ kind }) => kind === 'const')
      .flatMap(({ declarations }) => declarations ?? [])
      .flatMap(({ id, init }) => (id.name !== undefined && init ? [[id.name, init] as const] : [])),
  );
  parsed.set(source, constants);
  return constants;
}

/** 定数の値。表示されうる値（文字列・数値・真偽値・null）は、宣言した行と、文字列にした形で持つ */
type Value =
  | { readonly kind: 'text'; readonly prose: Prose }
  | { readonly kind: 'array'; readonly items: readonly Value[] }
  | { readonly kind: 'object'; readonly fields: Readonly<Record<string, Value>> };

/**
 * 式を、JavaScript が作るのと同じ値にする。型の注記は外し、参照は宣言の値をたどる。コードは実行しない。
 *
 * 読める形だけを挙げ、ほかの形は止める。飛ばすと、文面が変わっても見落とすため。
 */
function valueOf(
  node: Expression,
  constants: ReadonlyMap<string, Expression>,
  within: readonly string[],
): Value {
  const { line } = node.loc.start;
  const read = (part: Expression) => valueOf(part, constants, within);
  const text = (value: string): Value => ({ kind: 'text', prose: { line, text: value } });
  switch (node.type) {
    case 'StringLiteral':
    case 'NumericLiteral':
    case 'BooleanLiteral':
      return text(String(node.value));
    case 'NullLiteral':
      return text('null');
    case 'TemplateLiteral': {
      const embedded = node.expressions.map((part) => {
        const value = read(part);
        if (value.kind !== 'text') throw new Unreadable(part);
        return value.prose.text;
      });
      return text(node.quasis.map(({ value }, at) => value.cooked + (embedded[at] ?? '')).join(''));
    }
    case 'ArrayExpression': {
      const items = node.elements.flatMap((element) => {
        if (!element) throw new Unreadable(`${line} 行目からの配列の、空の要素`);
        if (element.type !== 'SpreadElement') return [read(element)];
        const spread = read(element.argument);
        if (spread.kind !== 'array') throw new Unreadable(element);
        return spread.items;
      });
      return { kind: 'array', items };
    }
    case 'ObjectExpression': {
      const fields = node.properties.flatMap((property): (readonly [string, Value])[] => {
        if (property.type === 'ObjectProperty' && !property.computed) {
          const { key, value } = property;
          return [[String(key.type === 'Identifier' ? key.name : key.value), read(value)]];
        }
        const spread = property.type === 'SpreadElement' ? read(property.argument) : undefined;
        if (spread?.kind !== 'object') throw new Unreadable(property);
        return Object.entries(spread.fields);
      });
      return { kind: 'object', fields: Object.fromEntries(fields) };
    }
    case 'TSAsExpression':
    case 'TSSatisfiesExpression':
    case 'TSNonNullExpression':
      return read(node.expression);
    case 'Identifier': {
      const value = constants.get(node.name);
      if (value && !within.includes(node.name))
        return valueOf(value, constants, [...within, node.name]);
      break;
    }
  }
  throw new Unreadable(node);
}

/**
 * 値に含まれる文面を、並びの順に返す。キーの名前は含まない。文を定数へ切り出すだけなら同じ文面のままで、参照を外す・
 * 並べ替える変更は違う文面になる。
 */
function proseOf(value: Value): Prose[] {
  if (value.kind === 'text') return [value.prose];
  return (value.kind === 'array' ? value.items : Object.values(value.fields)).flatMap(proseOf);
}

/**
 * 文書の文面と、読めなかった所。検査する文面が黙って減らないよう、呼び出し側は `unread` を失敗にする。
 * 定数の間には区切りを置く。定数をまたいで文を移した変更を、同じ文面とみなさないため。
 */
export function readProse(
  document: LegalDocument,
  file: string,
): { readonly prose: Prose[]; readonly unread: string | undefined } {
  if (!document.constants) {
    const prose = markdownProse(file);
    return { prose, unread: prose.length === 0 ? '文が 1 つも無い' : undefined };
  }
  try {
    const constants = readConstants(document.path, file);
    const parts = document.constants.map((name) => {
      const value = constants.get(name);
      const prose = value ? proseOf(valueOf(value, constants, [name])) : [];
      if (prose.length === 0) throw new Unreadable(`文面の無い定数 ${name}`);
      return prose;
    });
    return {
      prose: parts.flatMap((part, at) => [...(at > 0 ? [{ line: 1, text: '---' }] : []), ...part]),
      unread: undefined,
    };
  } catch (error) {
    if (!(error instanceof Unreadable)) throw error;
    const { reason } = error;
    if (typeof reason === 'string') return { prose: [], unread: reason };
    const code = normalized(file.slice(reason.start, reason.end)).slice(0, 60);
    return { prose: [], unread: `${reason.loc.start.line} 行目の ${code}` };
  }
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
      /[0-9０-９]+\s*(?:秒|分|時間|(?:営業)?日|週間|[かヶカケヵ箇]月|年)(?!法)|(?<![\w-])[0-9]+[ -](?:(?:business|calendar|working) )?(?:second|minute|hour|day|week|month|year)s?(?! (?:old|of age))(?![\w-])/giu,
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

/** 比べるための文面。空白の数と、語の間の折り返しの違いは残さない */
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
