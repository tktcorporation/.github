/**
 * エージェントが JSON ファイルに書く記録（review-question.ts・deliberation.ts）を読むための共通部品。
 * 記録の項目と、どこまで埋まっていれば通すかは、それぞれの記録のファイルが決める。
 */
import { readFile } from 'node:fs/promises';

/** 自由記述の項目の最小文字数。空欄や「…」のままの項目を止めるための下限で、中身の質は見ない。 */
export const MIN_TEXT = 10;

export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** 自由記述の項目を読む。短すぎれば errors に足して空文字を返す。 */
export function textField(
  errors: string[],
  owner: Record<string, unknown>,
  key: string,
  where: string,
): string {
  const value = owner[key];
  if (typeof value !== 'string' || value.trim().length < MIN_TEXT) {
    errors.push(`${where}.${key} は ${MIN_TEXT} 文字以上の文字列で書いてください`);
    return '';
  }
  return value.trim();
}

export type JsonResult = { ok: true; value: unknown } | { ok: false; errors: string[] };

export async function readJsonFile(path: string): Promise<JsonResult> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch {
    return { ok: false, errors: [`記録ファイル ${path} を読めません`] };
  }
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch {
    return { ok: false, errors: [`記録ファイル ${path} が JSON として読めません`] };
  }
}

/** 記録用の CLI の引数から `<flag> <ファイル>` を取り出す。指定が無ければ path は null。 */
export function takePathArg(
  args: string[],
  flag: string,
): { ok: true; path: string | null; rest: string[] } | { ok: false; errors: string[] } {
  const index = args.indexOf(flag);
  if (index === -1) return { ok: true, path: null, rest: args };
  const path = args[index + 1];
  if (path === undefined)
    return { ok: false, errors: [`${flag} の後に記録ファイルを指定してください`] };
  if (args.indexOf(flag, index + 1) !== -1)
    return { ok: false, errors: [`${flag} は 1 回だけ指定してください`] };
  return { ok: true, path, rest: [...args.slice(0, index), ...args.slice(index + 2)] };
}
