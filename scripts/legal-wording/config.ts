/**
 * 検査する文書の設定（`.config/legal-wording.json`）の形と読み取り。
 *
 * 検査の本体は同期で配り、どの文書をどこから読むかだけをリポジトリごとに書く。打ち間違いで検査が黙って
 * 弱まらないよう、知らない項目と足りない項目は失敗にする。
 */
export const CONFIG_PATH = '.config/legal-wording.json';

/** 規則に当たるが、法令・プラットフォームの求めや方針書の決定で書く語句 */
export type WordingExemption = { readonly text: string; readonly reason: string };

export type LegalDocument = {
  /** 指摘に出す文書の名前 */
  readonly name: string;
  readonly path: string;
  /** 文面を持つ TypeScript の定数。省くと、ファイル全体を Markdown の文面として読む */
  readonly constants?: readonly string[];
  /**
   * 画面に出る改訂日か版の正本。`pattern` は、値を 1 つ目の括弧で取り出す正規表現。`everyChange` を付けない文書では、
   * 文面を変えた日と比べるので、値は `YYYY-MM-DD` で始まる形にする
   */
  readonly revision: {
    readonly path: string;
    readonly pattern: string;
    /** 文面を変えたら、同じ日の改訂でも値を変えるか。版で再同意を求める文書は true にする */
    readonly everyChange?: boolean;
  };
  /** 期間の数字を書かない文書か。規約と特商法表記は、契約の期間などを数字で書くことを求められる */
  readonly forbidsDurations?: boolean;
  readonly exemptions?: readonly WordingExemption[];
};
export type LegalWordingConfig = {
  /** 文面を変えた日を数えるタイムゾーン */
  readonly timeZone: string;
  readonly documents: readonly LegalDocument[];
};

type Kind = 'string' | 'boolean' | ((value: unknown, at: string) => void);

function fail(at: string, message: string): never {
  throw new Error(`${CONFIG_PATH} の ${at} ${message}`);
}
/** オブジェクトの項目を確かめる。名前の末尾の `?` は、省ける項目 */
const object =
  (fields: Record<string, Kind>) =>
  (value: unknown, at: string): void => {
    if (typeof value !== 'object' || value === null || Array.isArray(value))
      fail(at, 'はオブジェクトで書いてください');
    const names = Object.keys(fields).map((field) => field.replace('?', ''));
    const unknown = Object.keys(value).find((key) => !names.includes(key));
    if (unknown) fail(at, `に知らない項目 ${unknown} があります`);
    for (const [field, kind] of Object.entries(fields)) {
      const name = field.replace('?', '');
      const item = (value as Record<string, unknown>)[name];
      if (item === undefined && field.endsWith('?')) continue;
      if (typeof kind === 'function') kind(item, `${at}.${name}`);
      else if (typeof item !== kind || item === '')
        fail(`${at}.${name}`, `は空でない ${kind} で書いてください`);
    }
  };
const list =
  (each: (value: unknown, at: string) => void) =>
  (value: unknown, at: string): void => {
    if (!Array.isArray(value) || value.length === 0) fail(at, 'は 1 件以上の配列で書いてください');
    value.forEach((item, index) => each(item, `${at}[${index}]`));
  };
const text = (value: unknown, at: string) => {
  if (typeof value !== 'string' || value === '') fail(at, 'は空でない string で書いてください');
};
const captures = (value: unknown, at: string) => {
  text(value, at);
  let groups = 0;
  try {
    // 空の選択肢を足して必ず一致させ、括弧の数だけを数える
    groups = (new RegExp(`${value}|`, 'u').exec('')?.length ?? 1) - 1;
  } catch {
    fail(at, 'は正規表現として読めません');
  }
  if (groups === 0) fail(at, 'に、値を取り出す括弧がありません');
};

const check = object({
  timeZone: 'string',
  documents: list(
    object({
      name: 'string',
      path: 'string',
      'constants?': list(text),
      revision: object({ path: 'string', pattern: captures, 'everyChange?': 'boolean' }),
      'forbidsDurations?': 'boolean',
      'exemptions?': list(object({ text: 'string', reason: 'string' })),
    }),
  ),
});

export function parseConfig(source: string): LegalWordingConfig {
  const value: unknown = JSON.parse(source);
  check(value, 'config');
  const config = value as LegalWordingConfig;
  const names = config.documents.map(({ name }) => name);
  // 過去の版の文書は、名前で探して比べる
  const repeated = names.find((name, at) => names.indexOf(name) !== at);
  if (repeated !== undefined) fail('config.documents', `に同じ name（${repeated}）が 2 つあります`);
  return config;
}
