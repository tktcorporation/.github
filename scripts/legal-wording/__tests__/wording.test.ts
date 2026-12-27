import { describe, expect, test } from 'bun:test';
import { parseConfig, type LegalDocument } from '../config.ts';
import {
  addedSentences,
  comparable,
  findWordingProblems,
  isRevisionReverted,
  isRevisionStale,
  readProse,
  readRevision,
  startsWithDate,
} from '../wording.ts';

const markdown: LegalDocument = {
  name: 'ポリシー',
  path: 'policy.md',
  revision: { path: 'versions.ts', pattern: "privacy: '([^']+)'" },
  forbidsDurations: true,
};
const inCode: LegalDocument = { ...markdown, path: 'copy.ts', constants: ['POLICY'] };
const found = (text: string, document: LegalDocument = markdown) =>
  findWordingProblems(document, [{ line: 1, text }]).map((problem) => problem.text);

describe('文面の読み取り', () => {
  test('Markdown は frontmatter を除き、元の行番号で返す', () => {
    const { prose } = readProse(markdown, '---\ntitle: `d1_table`\n---\n\n# 方針\n取得します。\n');
    expect(prose).toEqual([
      { line: 5, text: '# 方針' },
      { line: 6, text: '取得します。' },
    ]);
  });

  test('定数の値だけを、出てくる順に読む', () => {
    const source = [
      'const menu = { save: "保存" };',
      '/*',
      'export const POLICY = ["前の文"];',
      '*/',
      'export const POLICY: readonly Section[] = [',
      '  // "コメントの中" は読まない',
      '  { title: "第1条", "sub_items": ["「\\"等\\"」を取得します。", \'続き\'] },',
      '] as const satisfies readonly Section[];',
      "const NOTICE = '請求に応じます。';",
      'const after = "別の文言";',
    ].join('\n');
    expect(readProse({ ...inCode, constants: ['POLICY', 'NOTICE'] }, source)).toEqual({
      prose: [
        { line: 7, text: '第1条' },
        { line: 7, text: '「"等"」を取得します。' },
        { line: 7, text: '続き' },
        { line: 1, text: '---' },
        { line: 9, text: '請求に応じます。' },
      ],
      unread: undefined,
    });
  });

  const read = (policy: string, notice = 'const NOTICE = "開示します";') =>
    readProse(inCode, `${notice}\nconst POLICY = ${policy};`);
  const texts = (policy: string, notice?: string) => {
    const { prose, unread } = read(policy, notice);
    expect(unread).toBeUndefined();
    return comparable(prose);
  };

  test.each([
    ['定数への切り出し', '["取得します", NOTICE]', '["取得します", "開示します"]'],
    ['配列の展開', '["取得します", ...[NOTICE]]', '["取得します", "開示します"]'],
    ['文中への埋め込み', '[`請求には${NOTICE}。`]', '["請求には開示します。"]'],
    ['キーの名前', '[{ storage_type: "a" }]', '[{ "title": "a" }]'],
    ['型と引用符', '[{ a: ["a"] as const }] satisfies readonly S[]', "[{ a: ['a'] }]"],
  ])('%sだけの違いは、同じ文面になる', (_, one, other) => {
    expect(texts(one)).toBe(texts(other));
  });

  // 読み取った文面が、実際に動かした値とずれていないこと。ずれると、表示が変わっても同じ文面に見える
  test.each([
    '["a", ...LIST, `${COUNT}日、${LIST_ITEM}、${true}、${null}`]',
    '[{ ...ITEM, title: "上書き" }, { title: "先", ...ITEM }, { title: "重複", title: "後" }]',
    '[{ 2: "二", 1: "一", "b": "ビー" }, "改\\n行\\u3042", `折り\n返し`, 1_000, 0x10, 1e21]',
    '[[["入れ子"]], { a: { b: ["c"] } }, "月額${plus}"]',
  ])('実際の値と同じ文面を読む: %s', (policy) => {
    const declared =
      'const LIST = ["x", "y"]; const COUNT = 30; const LIST_ITEM = "z"; const ITEM = { title: "元", body: "本文" };';
    const flat = (value: unknown): string[] =>
      typeof value === 'object' && value !== null
        ? Object.values(value).flatMap(flat)
        : [String(value)];
    const { prose, unread } = read(policy, declared);
    expect(unread).toBeUndefined();
    const actual: unknown = new Function(`${declared} return ${policy};`)();
    expect(prose.map(({ text }) => text)).toEqual(flat(actual));
  });

  test.each([
    ['参照を外す', '["a", NOTICE]', '["a"]'],
    ['並べ替え', '["a", NOTICE]', '[NOTICE, "a"]'],
    ['数値', '[{ days: 30 }]', '[{ days: 90 }]'],
    ['文中の数値', '[`${30}日`]', '[`${90}日`]'],
    ['真偽値', '[{ shown: true }, "a"]', '[{ shown: false }, "a"]'],
    ['表示する側が埋める目印', "['月額${plus}']", "['月額${voice}']"],
  ])('%sの変更は、違う文面になる', (_, one, other) => {
    expect(texts(one)).not.toBe(texts(other));
  });

  test('数値の定数は、埋め込んだ文の期間として読む', () => {
    const { prose } = read('[`${NOTICE}日で消します`]', 'const NOTICE = 30;');
    expect(findWordingProblems(markdown, prose).map(({ text }) => text)).toEqual(['30日']);
  });

  test.each([
    ['import した値', '["a", OTHER]', 'import { OTHER } from "./other";', 'OTHER'],
    ['宣言の無い名前', '[`${__APP_MAIL__}`]', undefined, '行目の __APP_MAIL__'],
    ['書き換えられる変数', '["a", other]', 'let other = "b";', 'other'],
    ['自分への参照', '["a", ...POLICY]', undefined, 'POLICY'],
    ['定数のキー', '[NOTICE.mail]', 'const NOTICE = { mail: "a" };', '行目の NOTICE.mail'],
    ['関数の呼び出し', '["a", contact("b")]', undefined, 'contact("b")'],
    ['計算', '[`${1 + 2}日`]', undefined, '1 + 2'],
    ['文に埋め込んだ配列', '[`${NOTICE}`]', 'const NOTICE = ["a"];', '行目の NOTICE'],
    ['文に埋め込んだオブジェクト', '[`${{ text: "a" }}`]', undefined, '{ text: "a" }'],
    ['配列でない値の展開', '[...NOTICE]', undefined, '...NOTICE'],
    ['メソッド', '[{ get a() { return "b"; } }]', undefined, 'get a()'],
    ['条件式', '[open ? "a" : "b"]', undefined, 'open ? "a"'],
    ['空の要素', '["a", , "b"]', undefined, '空の要素'],
    ['文面の無い定数', '[]', undefined, 'POLICY'],
    ['構文の誤り', '["a"', undefined, '構文の誤り'],
  ])('%sは、読めない所として返す', (_, policy, notice, at) => {
    expect(read(policy, notice)).toEqual({ prose: [], unread: expect.stringContaining(at) });
  });

  test('定数か文が見つからなければ、読めない所として返す', () => {
    expect(readProse(inCode, 'const other = "a";').unread).toContain('POLICY');
    expect(readProse(markdown, '').unread).toBeDefined();
  });

  test('`;` を書かないファイルと JSX のファイルも読む', () => {
    const source = 'export const POLICY = "取得します"\nexport const Menu = () => <p>保存</p>\n';
    expect(readProse({ ...inCode, path: 'copy.tsx' }, source).prose).toEqual([
      { line: 1, text: '取得します' },
    ]);
  });
});

describe('実装の細部を指す語', () => {
  test.each([
    ['ログイン情報はトークンとして保存します。', ['トークン']],
    ['We store it in a database.', ['database']],
    ['`user_events` に残します。', ['`user_events`']],
    ['/poll で作った内容', ['/poll']],
    ['ブラウザごとに記録します。', ['ブラウザごと']],
    ['recorded for each browser', ['each browser']],
    ['セッション毎に残します。', ['セッション毎']],
    ['180日間保存します。', ['180日']],
    ['kept for 90 days', ['90 days']],
  ])('%s', (text, expected) => {
    expect(found(text)).toEqual(expected);
  });

  test.each([
    '例えば、IP アドレス、Cookie 等の識別子、アクセス日時等を取得します。',
    '[問い合わせ先](https://example.com/a_b/token)',
    '{contact_email} と {{app_name}} へご連絡ください。',
    '2026年12月27日に改定しました。施行日は12月27日です。',
    '令和8年12月27日',
    '窓口は support_team@example.com です。',
    'ハッシュタグとキャッシュバック',
    '民法第548条の4と、個人情報保護法に従います。',
    'キャッシュレス決済に対応します。',
  ])('普通の文は通す: %s', (text) => {
    expect(found(text)).toEqual([]);
  });

  test('期間の数字は、書かないと決めた文書だけで止める', () => {
    expect(found('30日間の無料期間', { ...markdown, forbidsDurations: false })).toEqual([]);
    expect(found('30 営業日以内')).toEqual(['30 営業日']);
    expect(found('within 7 business days')).toEqual(['7 business days']);
  });

  test('理由を付けて外した語句は通し、ほかの場所の同じ語は止める', () => {
    const document = {
      ...markdown,
      exemptions: [{ text: '保存先のデータベース', reason: '法令' }],
    };
    expect(found('保存先のデータベースは国外です。', document)).toEqual([]);
    expect(found('データベースに保存します。', document)).toEqual(['データベース']);
  });
});

describe('変わった文と改訂日', () => {
  const prose = (text: string) => [{ line: 1, text }];

  test('変わった文だけを全文で返し、空白の違いは数えない', () => {
    expect(
      addedSentences(prose('取得します。使います。'), prose('取得します。分析に使います。')),
    ).toEqual(['分析に使います。']);
    expect(comparable(prose('a  b'))).toBe(comparable(prose('a b')));
    expect(comparable(prose('a b'))).not.toBe(comparable(prose('ab')));
    expect(comparable([...prose('提供しない'), ...prose('情報')])).not.toBe(
      comparable(prose('提供しない情報')),
    );
  });

  test('改訂日の正本から値を読む', () => {
    expect(readRevision(markdown, "terms: '1', privacy: '2026-01-02-v1'")).toBe('2026-01-02-v1');
    expect(readRevision(markdown, 'privacy: next')).toBeUndefined();
  });

  test('日付で始まる値だけを、文面を変えた日と比べられるとみなす', () => {
    expect(startsWithDate('2026-01-02-v1')).toBe(true);
    expect(startsWithDate('2026年1月2日')).toBe(false);
  });

  test.each([
    ['2026-01-02-v1', '2026-01-01-v3', true],
    ['2026-01-02-v2', '2026-01-02-v1', true],
    ['2026-01-02-v9', '2026-01-02-v10', false],
    ['2026-01-02', '2026-01-02', false],
    ['v3', 'v1', false],
  ])('%s から %s は、戻っているか: %s', (past, head, expected) => {
    expect(isRevisionReverted(past, head)).toBe(expected);
  });

  test('同じ日の改訂の上に重ねる変更は、版を毎回変える文書だけで止める', () => {
    const same = { base: '2026-01-02', head: '2026-01-02' };
    const thatDay = (day: string) => '2026-01-02' <= day;
    const nextDay = (day: string) => '2026-01-03' <= day;
    expect(isRevisionStale(markdown, same, thatDay)).toBe(false);
    expect(isRevisionStale(markdown, same, nextDay)).toBe(true);
    const everyChange = { ...markdown, revision: { ...markdown.revision, everyChange: true } };
    expect(isRevisionStale(everyChange, same, thatDay)).toBe(true);
    expect(isRevisionStale(everyChange, { ...same, head: '2026-01-02-v2' }, thatDay)).toBe(false);
    expect(isRevisionStale(everyChange, { ...same, head: '2026-01-02-v2' }, nextDay)).toBe(true);
    expect(isRevisionStale(everyChange, { ...same, head: '2026-01-03-v1' }, nextDay)).toBe(false);
  });
});

describe('設定', () => {
  const config = { timeZone: 'Asia/Tokyo', documents: [markdown] };

  test('正しい設定を読む', () => {
    expect(parseConfig(JSON.stringify(config))).toEqual(config);
  });

  test.each([
    ['同じ名前の文書', { ...config, documents: [markdown, markdown] }, 'ポリシー'],
    ['知らない項目', { ...config, documents: [{ ...markdown, constant: ['A'] }] }, 'constant'],
    ['文書が無い', { ...config, documents: [] }, 'documents'],
    [
      '理由の無い除外',
      { ...config, documents: [{ ...markdown, exemptions: [{ text: 'a' }] }] },
      'reason',
    ],
    [
      '括弧の無い正規表現',
      { ...config, documents: [{ ...markdown, revision: { path: 'a', pattern: 'x' } }] },
      'pattern',
    ],
  ])('%sなら失敗する', (_, value, at) => {
    expect(() => parseConfig(JSON.stringify(value))).toThrow(at);
  });
});
