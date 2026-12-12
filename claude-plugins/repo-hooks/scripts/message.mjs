// 利用者と Claude へ出す文は、すべてこのファイルの関数で作って書き出す。
// 文に差し込む値（リポジトリ・ブランチ・パスの名前、ファイルやエラーの文）はほかの人が名付けうるので、
// ここで作った文（Message）でなければ一律に引用する。ほかのファイルで文を組み立てたり出力へ書いたりすると、
// テストの静的検査（message-boundary.test.mjs）が落とす。保証の本体は、書き出しの関数が Message しか受け付けないこと。

const MAX_VALUE_LENGTH = 120;
/** JSON.stringify が逃がさないが、文の見え方や区切りを崩す文字。 */
const UNSAFE = /[`\u0080-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;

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
 * JSON は改行・制御文字・引用符を逃がす。JSON が残す文字のうち、行の区切りになりうる U+2028・U+2029、表示の順を入れ替える
 * 双方向の制御文字、C1 制御文字、コードの区切りになるバッククォートも逃がす。
 */
function quote(value) {
  if (value instanceof Message || typeof value === 'number') return String(value);
  const text = String(value);
  const short = text.length > MAX_VALUE_LENGTH ? `${text.slice(0, MAX_VALUE_LENGTH)}…` : text;
  return JSON.stringify(short).replace(UNSAFE, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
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
  if (/[\u0000-\u001f\u007f-\u009f`\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/.test(dir)) return null;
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
