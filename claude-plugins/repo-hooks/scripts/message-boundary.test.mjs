// 「文の組み立て」の静的検査。利用者と Claude へ出す文を message.mjs だけで作らせ、差し込む値の引用を漏らさない。
// セッションの中で動くスクリプトはすべて検査する。除くのは、文を作る message.mjs 自身、テスト、
// 開発者が手元と CI で動かす generate-hooks.mjs（読むのは配布元の設定で、出力はセッションへ届かない）だけ。

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { cdCommand, isMessage, list, say, writeError } from './message.mjs';

const { Lang, parse } = createRequire(import.meta.url)('@ast-grep/napi');

const scripts = dirname(fileURLToPath(import.meta.url));
const NOT_CHECKED = new Set(['message.mjs', 'generate-hooks.mjs']);
const checked = readdirSync(scripts).filter(
  (name) => name.endsWith('.mjs') && !name.endsWith('.test.mjs') && !NOT_CHECKED.has(name),
);

/** ソースの中で、文を message.mjs を通さずに組み立てたり書き出したりしている箇所。 */
export function violations(source) {
  const root = parse(Lang.JavaScript, source).root();
  const found = [];
  const at = (node, rule) =>
    found.push(`${node.range().start.line + 1}: ${rule}: ${node.text().slice(0, 60)}`);
  const prose = (text) => /\s/.test(text);
  for (const template of root.findAll({ rule: { kind: 'template_string' } })) {
    if (
      !template.children().some((part) => part.kind() === 'string_fragment' && prose(part.text()))
    )
      continue;
    const parent = template.parent();
    const tagged =
      parent?.kind() === 'call_expression' &&
      parent.field('function')?.text() === 'say' &&
      parent.field('arguments')?.id() === template.id();
    if (!tagged) at(template, 'build sentences with say``');
  }
  for (const sum of root.findAll({
    rule: { kind: 'binary_expression', has: { field: 'operator', regex: '^\\+$' } },
  })) {
    const operands = [sum.field('left'), sum.field('right')];
    if (
      operands.some(
        (operand) =>
          (operand?.kind() === 'string' || operand?.kind() === 'template_string') &&
          prose(operand.text()),
      )
    )
      at(sum, 'build sentences with say``, not +');
  }
  const writers = {
    any: [
      { pattern: 'process.stdout' },
      { pattern: 'process.stderr' },
      { pattern: 'process.emitWarning' },
      { kind: 'identifier', regex: '^(console|writeSync)$' },
      { kind: 'shorthand_property_identifier_pattern', regex: '^(stdout|stderr)$' },
    ],
  };
  for (const write of root.findAll({ rule: writers }))
    at(write, 'write output with writeError or writeHookOutput');
  // say を関数として呼んだり別名にしたりすると、引用しない Message を作れる（実行時にも止めるが、書いた時点で落とす）。
  for (const name of root.findAll({ rule: { kind: 'identifier', regex: '^say$' } })) {
    const parent = name.parent();
    if (parent?.kind() === 'import_specifier') continue;
    const tag =
      parent?.kind() === 'call_expression' &&
      parent.field('function')?.id() === name.id() &&
      parent.field('arguments')?.kind() === 'template_string';
    if (!tag) at(name, 'use say only as a template tag');
  }
  return found;
}

describe('文の組み立て', () => {
  test('セッションで動くスクリプトは、文を say で作り、writeError・writeHookOutput で書き出す', () => {
    assert.ok(
      checked.includes('run-repo-hook.mjs') &&
        checked.includes('outside-repo-notice.mjs') &&
        checked.includes('lib.mjs'),
      checked.join(', '),
    );
    for (const name of checked)
      assert.deepEqual(violations(readFileSync(join(scripts, name), 'utf8')), [], name);
  });
  test('hooks.json が動かすスクリプトはすべて検査の対象にある', () => {
    const hooks = JSON.parse(
      readFileSync(join(scripts, '..', 'hooks', 'hooks.json'), 'utf8'),
    ).hooks;
    const used = new Set(
      Object.values(hooks)
        .flat()
        .flatMap((group) => group.hooks)
        .map((hook) => hook.args?.[0]?.split('/').pop()),
    );
    for (const name of used) assert.ok(checked.includes(name), name);
  });
  test('検査は、say 以外で組み立てた文・+ でつないだ文・直接の書き出しを見つける', () => {
    assert.equal(violations('const a = `the branch ${b} tracks ${c}`;').length, 1);
    assert.equal(violations('const a = other`the branch ${b}`;').length, 1);
    assert.equal(violations("const a = 'the branch ' + b;").length, 1);
    assert.equal(
      violations('process.stderr.write(x); process.stdout.write(y); console.error(z);').length,
      3,
    );
    assert.equal(
      violations(
        'writeSync(2, x); process.stdout.end(x); const { stderr } = process; process.emitWarning(x);',
      ).length,
      4,
    );
    assert.equal(violations('const m = say([raw]); const f = say;').length, 2);
    assert.deepEqual(
      violations('const a = say`the branch ${b}`; const r = `branch.${b}.merge`; writeError(a);'),
      [],
    );
  });
});

describe('message.mjs', () => {
  test('差し込む値は 1 行の JSON の文字列にし、作った文と数はそのまま入れる', () => {
    assert.equal(String(say`a ${'x\ny'} b`), 'a "x\\ny" b');
    assert.equal(String(say`${'a`b\u2028c'}`), '"a\\u0060b\\u2028c"');
    assert.equal(String(say`${'x'.repeat(200)}`).length, 125);
    assert.equal(String(say`n=${3} ${say`inner ${'v'}`}`), 'n=3 inner "v"');
    assert.equal(String(list(['a', say`b`], ' or ')), '"a" or b');
    assert.ok(isMessage(say`x`));
  });
  test('cd の例は sh の 1 語に引用し、区切りを崩す文字を含むパスでは作らない', () => {
    assert.equal(String(cdCommand("/w/a'b")), "`cd '/w/a'\\''b'`");
    assert.equal(cdCommand('/w/a\nb'), null);
    assert.equal(cdCommand('/w/a`b'), null);
  });
  test('書き出しは say で作った文だけを受け付け、say はタグとしてだけ使える', () => {
    assert.throws(() => writeError('plain text'), TypeError);
    assert.throws(() => say(['raw text']), TypeError);
  });
  test('双方向の制御文字と C1 制御文字も逃がし、そのパスでは cd の例を作らない', () => {
    assert.equal(String(say`${'a\u202eb\u0085c\u2066d'}`), '"a\\u202eb\\u0085c\\u2066d"');
    assert.equal(cdCommand('/w/a\u202eb'), null);
    assert.equal(String(say`${'a\u200fb\u061cc\u200ed'}`), '"a\\u200fb\\u061cc\\u200ed"');
    assert.equal(cdCommand('/w/a\u200fb'), null);
    // 見えない書式文字・DEL・私用領域・BMP の外のタグ文字も逃がし、cd の例にしない
    assert.equal(String(say`${'a\u200bb\u007fc\ue000d'}`), '"a\\u200bb\\u007fc\\ue000d"');
    assert.equal(String(say`${'a\u{e0041}b'}`), '"a\\udb40\\udc41b"');
    for (const char of ['\u200b', '\u007f', '\ue000', '\u{e0041}'])
      assert.equal(cdCommand(`/w/a${char}b`), null, char);
    // 表示されない異体字セレクタ・ハングルのフィラーも逃がし、値の先頭の結合文字は引用符に重ならないよう逃がす
    assert.equal(String(say`${'a\ufe0fb\u{e0100}c\u3164d'}`), '"a\\ufe0fb\\udb40\\udd00c\\u3164d"');
    assert.equal(String(say`${'\u0338x\u0301'}`), '"\\u0338x\\u0301"');
    assert.equal(cdCommand('/w/a\u3164b'), null);
    // 引用が閉じたように見せる引用符と、半角の空白以外の空白に見える文字も逃がす
    assert.equal(
      String(say`${'a\u201db\uff02c\u3000d\u2800e f'}`),
      '"a\\u201db\\uff02c\\u3000d\\u2800e f"',
    );
    // 句読点の分類に入らない、二重引用符に似た文字も逃がす
    for (const char of [
      '\u2033',
      '\u02ba',
      '\u05f4',
      '\u3003',
      '\u301e',
      '\u02ee',
      '\u2036',
      '\u02dd',
    ]) {
      assert.equal(
        String(say`${`a${char}b`}`),
        `"a\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}b"`,
        char,
      );
    }
    // ASCII の外の文字はすべて逃がし、印字できる ASCII はそのまま。' に似た文字を含むパスは cd の例にしない
    assert.equal(String(say`${'日本 é ˶ ײ'}`), '"\\u65e5\\u672c \\u00e9 \\u02f6 \\u05f2"');
    assert.equal(String(say`${"a-b_c/d.e~f'g"}`), '"a-b_c/d.e~f\'g"');
    for (const char of ['\uff07', '\u02bc', '\ua78c', '\u00b4', '\u055a'])
      assert.equal(cdCommand(`/w/a${char}b`), null, char);
  });
});
