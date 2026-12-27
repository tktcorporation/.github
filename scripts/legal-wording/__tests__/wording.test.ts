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
const inCode: LegalDocument = { ...markdown, path: 'copy.ts', constants: ['POLICY', 'NOTICE'] };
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

  test('定数の中の文字列だけを、値の終わりまで読む', () => {
    const source = [
      'const menu = { save: "保存" };',
      '// const POLICY = ["コメント"]',
      'export const POLICY: readonly Section[] = [',
      '  // "コメントの中" は読まない',
      '  { title: "第1条", items: ["「\\"等\\"」を取得します。", \'続き\'] },',
      '] as const satisfies readonly Section[];',
      "const NOTICE = '請求に応じます。';",
      'const after = "別の文言";',
    ].join('\n');
    expect(readProse(inCode, source).prose).toEqual([
      { line: 5, text: '第1条' },
      { line: 5, text: '「"等"」を取得します。' },
      { line: 5, text: '続き' },
      { line: 1, text: '---' },
      { line: 7, text: '請求に応じます。' },
    ]);
  });

  test('文面を読めなかった定数の名前を返す', () => {
    expect(readProse(inCode, 'const POLICY = ["a"];').unread).toEqual(['NOTICE']);
    expect(readProse(inCode, 'const POLICY = ["a", COMMON];\nconst NOTICE = "a";').unread).toEqual([
      'COMMON',
    ]);
    expect(readProse(inCode, 'const POLICY = ["a", NOTICE];\nconst NOTICE = "a";').unread).toEqual(
      [],
    );
    expect(
      readProse(inCode, 'const POLICY = ["a"];\nconst NOTICE = `${CONTACT}へ`;').unread,
    ).toEqual(['CONTACT']);
    expect(readProse(markdown, '').unread).toEqual(['policy.md']);
  });

  describe('ほかの定数の参照', () => {
    const read = (policy: string, notice = 'const NOTICE = "開示します";') =>
      readProse(inCode, `${notice}\nconst POLICY = ${policy};`);
    const texts = (policy: string) => comparable(read(policy).prose);

    test('文を定数へ切り出すだけなら、同じ文面のまま', () => {
      expect(texts('["取得します", NOTICE]')).toBe('取得します 開示します');
      expect(texts('[`請求には${NOTICE}。`]')).toBe('請求には開示します。');
      expect(texts('[...NOTICE]')).toBe('開示します');
    });

    test('参照を外す・並べ替える変更は、違う文面になる', () => {
      const whole = texts('["取得します", NOTICE]');
      expect(texts('["取得します"]')).not.toBe(whole);
      expect(texts('[NOTICE, "取得します"]')).not.toBe(whole);
    });

    test('小文字の定数や import した名前も、並べていなければ挙げる', () => {
      const { unread } = read(
        '["a", NOTICE, ...shared, `${retention}`, { title: x.title }]',
        [
          'import { retention, type Other } from "./other";',
          'const NOTICE = "a";',
          'const shared = ["b"];',
          'const title = "c";',
        ].join('\n'),
      );
      expect(unread).toEqual(['shared', 'retention']);
    });

    test('`NAME.key` の形の参照は、どの文か決められないので挙げる', () => {
      const notice = 'const NOTICE = { mail: "p@x", support: "s@x" };';
      expect(read('[`連絡先は${NOTICE.mail}`]', notice).unread).toEqual(['NOTICE.mail']);
      expect(read('[{ value: NOTICE.support }]', notice).unread).toEqual(['NOTICE.support']);
    });

    test('数値・番号・宣言の見つからない名前も、変われば違う文面になる', () => {
      for (const [before, after] of [
        ['[{ days: 30 }]', '[{ days: 90 }]'],
        ['[`${30}日`]', '[`${90}日`]'],
        ['["a", list[0]]', '["a", list[1]]'],
        ['[{ mail: __APP_MAIL__ }, "a"]', '[{ mail: __APP_OTHER__ }, "a"]'],
        ['[`連絡先は${__APP_MAIL__}`]', '[`連絡先は${__APP_OTHER__}`]'],
      ])
        expect(texts(`${after}`)).not.toBe(texts(`${before}`));
    });

    test('数値の定数は、埋め込んだ文の期間として読む', () => {
      const { prose, unread } = read('[`${NOTICE}日で消します`]', 'const NOTICE = 30;');
      expect(unread).toEqual([]);
      expect(findWordingProblems(markdown, prose).map(({ text }) => text)).toEqual(['30日']);
    });

    test('型の注記と、別名の import は参照とみなさない', () => {
      const { prose, unread } = read(
        '[{ items: ["a"] as const, n: NOTICE } satisfies readonly Section[]]',
        [
          'import { Section } from "./types";',
          'import { a as b, type c as d } from "./other";',
          'const NOTICE = "c";',
        ].join('\n'),
      );
      expect({ text: comparable(prose), unread }).toEqual({ text: 'a c', unread: [] });
    });

    test('定数が 1 つも見つからなければ、文面は空になる', () => {
      expect(readProse(inCode, 'const other = "a";').prose).toEqual([]);
    });
  });

  test('引用符の文字列の中の `${}` は、表示する側が埋める目印として読む', () => {
    const read = (text: string) =>
      readProse({ ...inCode, constants: ['POLICY'] }, `const POLICY = ["${text}"];`).prose;
    expect(comparable(read('月額${plus}'))).not.toBe(comparable(read('月額${voice}')));
  });

  test('コメントに残した古い宣言ではなく、今の定数を読む', () => {
    const source = '/*\nexport const POLICY = ["前の文"];\n*/\nexport const POLICY = ["今の文"];';
    expect(readProse({ ...inCode, constants: ['POLICY'] }, source)).toEqual({
      prose: [{ line: 4, text: '今の文' }],
      unread: [],
    });
  });

  test('`;` を書かないファイルでは、次の宣言の前までを読む', () => {
    const source = 'export const POLICY = "取得します"\nexport const MENU = "保存"\n';
    expect(readProse({ ...inCode, constants: ['POLICY'] }, source)).toEqual({
      prose: [{ line: 1, text: '取得します' }],
      unread: [],
    });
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
