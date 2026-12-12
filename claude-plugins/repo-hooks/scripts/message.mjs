// 利用者と Claude へ出す文は、すべてこのファイルの関数で作って書き出す。
// 文に差し込む値（リポジトリ・ブランチ・パスの名前、ファイルやエラーの文）はほかの人が名付けうるので、
// ここで作った文（Message）でなければ一律に引用する。ほかのファイルで文を組み立てたり出力へ書いたりすると、
// テストの静的検査（message-boundary.test.mjs）が落とす。保証の本体は、書き出しの関数が Message しか受け付けないこと。

const MAX_VALUE_LENGTH = 120;
/**
 * 文の見え方や区切りを崩す文字。制御文字（Cc）、見えない書式文字（Cf: 双方向の制御・ゼロ幅・タグ文字など）、
 * 私用領域（Co）、行と段落の区切り（Zl・Zp）、対にならないサロゲート（Cs）、表示されない文字（異体字セレクタ・ハングルの
 * フィラーなど Default_Ignorable_Code_Point）、引用が閉じたように見せる引用符（Pi・Pf・全角の "）、半角の空白以外の空白に見える
 * 文字、コードの区切りになるバッククォート。
 * 引用（quote）と cd の例（cdCommand）が同じ集合を使う。
 */
const UNSAFE = /[`\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\p{Pi}\p{Pf}\uff02\u02b9-\u02bb\u02dd\u02ee\u05f3\u05f4\u2032-\u2037\u3003\u301d-\u301f\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000\u2800]/gu;

/** 1 文字を \uXXXX で書く。BMP の外の文字はサロゲートの対で書く。 */
const escapeChar = (char) =>
  [...Array(char.length).keys()].map((index) => `\\u${char.charCodeAt(index).toString(16).padStart(4, '0')}`).join('');

/** このファイルの関数で作った文。差し込んでも引用し直さない。 */
class Message {
  #text;
  constructor(text) {
    this.#text = text;
  }
  toString() {
    return this.#text;
  }
  toJSON() {
    return this.#text;
  }
}

export const isMessage = (value) => value instanceof Message;

/**
 * 差し込む値を文の一部にする。Message と数はそのまま、それ以外は長さを絞って JSON の文字列にする。
 * JSON は改行・制御文字・引用符を逃がす。JSON が残す文字のうち UNSAFE に当たるものも逃がす。
 */
function quote(value) {
  if (value instanceof Message || typeof value === 'number') return String(value);
  const text = String(value);
  const short = text.length > MAX_VALUE_LENGTH ? `${text.slice(0, MAX_VALUE_LENGTH)}…` : text;
  // 値の先頭の結合文字は、開きの引用符に重なって引用の区切りを見えにくくするので逃がす。
  return JSON.stringify(short).replace(UNSAFE, escapeChar).replace(/^"(\p{M})/u, (_, mark) => `"${escapeChar(mark)}`);
}

/** 文を作るタグ。say`the branch ${branch} tracks ${merge}` */
export function say(strings, ...values) {
  // 関数として呼ぶと、引用しない文字列から Message を作れてしまう。タグとして呼んだときの文字列の配列だけを受け付ける。
  if (!Array.isArray(strings?.raw) || !Object.isFrozen(strings)) throw new TypeError('say is a template tag');
  let text = strings[0];
  values.forEach((value, index) => {
    text += quote(value) + strings[index + 1];
  });
  return new Message(text);
}

/** 値を引用して区切りでつなぐ。 */
export function list(values, separator = ', ') {
  return new Message(values.map(quote).join(separator));
}

/**
 * sh でそのまま使える `cd '<dir>'`。シングルクォートは '\'' で逃がす。制御文字やバッククォートなど、
 * 引用しても行やコードの区切りを崩す文字を含むパスは例にしない（null）。
 */
export function cdCommand(dir) {
  if (dir.search(UNSAFE) !== -1) return null;
  return new Message(`\`cd '${dir.replaceAll("'", "'\\''")}'\``);
}

function check(message) {
  if (!(message instanceof Message)) throw new TypeError('repo-hooks writes only messages made with say');
  return String(message);
}

/** stderr へ 1 行書く。 */
export function writeError(message) {
  process.stderr.write(`${check(message)}\n`);
}

/** hook の出力の JSON を stdout へ書く。systemMessage と additionalContext は Message に限る。 */
export function writeHookOutput({ systemMessage, additionalContext, hookEventName } = {}) {
  const output = {};
  if (systemMessage !== undefined) output.systemMessage = check(systemMessage);
  if (additionalContext !== undefined) output.hookSpecificOutput = { hookEventName, additionalContext: check(additionalContext) };
  process.stdout.write(`${JSON.stringify(output)}\n`);
}

/**
 * CLI の main が投げたときと、捕まえていない例外の扱い。エラーの文も引用して書き、exitCode で終える。
 * quiet なら何も書かない（知らせるだけの hook は、失敗しても黙って終える）。
 */
export function handleCrashes(exitCode, { quiet = false } = {}) {
  const crashed = (error) => {
    if (!quiet) {
      try {
        writeError(say`repo-hooks failed: ${error?.message ?? error}`);
      } catch {
        // 書けなくても終了コードで返す
      }
    }
    process.exit(exitCode);
  };
  process.on('uncaughtException', crashed);
  process.on('unhandledRejection', crashed);
  return crashed;
}
