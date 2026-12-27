/** 検査 CLI とフックを、文面を TypeScript の定数に持つ小さなリポジトリで通しで動かす。 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const SOURCE = resolve(import.meta.dir, '..');
const SKILL = '.claude/skills/legal-doc-writing/SKILL.md';
let root = '';

const run = (command: string[], options: { stdin?: string; ci?: boolean } = {}) => {
  const { GITHUB_BASE_REF: _, CI: __, ...env } = process.env;
  const result = Bun.spawnSync(command, {
    cwd: root,
    env: options.ci ? { ...env, CI: 'true' } : env,
    stdin: Buffer.from(options.stdin ?? ''),
  });
  return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() };
};
const git = (...args: string[]) => {
  const { code, err } = run([
    'git',
    '-c',
    'user.name=t',
    '-c',
    'user.email=t@example.com',
    ...args,
  ]);
  if (code !== 0) throw new Error(err);
};
const check = (...flags: string[]) => run(['node', 'scripts/legal-wording/cli.ts', ...flags]);
const write = (path: string, text: string) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
};
/** 文面と版、法的文書と関係の無い文言 */
const copy = (policy: string, menu = '保存') =>
  write('copy.ts', `export const MENU = "${menu}";\nexport const POLICY = ["${policy}"];\n`);
const version = (value: string) =>
  write('versions.ts', `export const V = { privacy: "${value}" };\n`);

const BASE = '閲覧の情報を取得します。';
const PLAIN = '閲覧と操作の情報を取得します。';
const DETAILED = '閲覧の情報を、ブラウザごとに取得します。';

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'legal-wording-'));
  cpSync(SOURCE, join(root, 'scripts/legal-wording'), { recursive: true });
  write(
    '.config/legal-wording.json',
    JSON.stringify({
      timeZone: 'Asia/Tokyo',
      documents: [
        {
          name: 'ポリシー',
          path: 'copy.ts',
          constants: ['POLICY'],
          revision: { path: 'versions.ts', pattern: 'privacy: "([^"]+)"', everyChange: true },
        },
      ],
    }),
  );
  write(SKILL, '# スキル\n\n## 1 文ずつ確かめる\n\n細かすぎないか。\n\n## 次の節\n');
  copy(BASE);
  version('2026-01-01-v1');
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-qm', 'base');
  git('checkout', '-qb', 'topic');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('lint と CI', () => {
  test('文面が base と同じなら、案内を出さずに通る', () => {
    copy(BASE, '保存する');
    const { code, out } = check();
    expect(code).toBe(0);
    expect(out).not.toContain('足した文');
  });

  test('細かすぎる語と、変えていない版で落ちる', () => {
    copy(DETAILED);
    const { code, err } = check();
    expect(code).toBe(1);
    expect(err).toContain('copy.ts:2 ポリシーの「ブラウザごと」');
    expect(err).toContain('2026-01-01-v1 のままです');
  });

  test('版を上げた分類の言葉の文は通り、足した文と確かめ方が出る', () => {
    copy(PLAIN);
    version('2026-01-01-v2');
    const { code, out } = check();
    expect(code).toBe(0);
    expect(out).toContain(`ポリシー: ${PLAIN}`);
    expect(out).toContain('細かすぎないか。');
    expect(out).not.toContain('次の節');
  });

  test('CI では案内を出さず、base を辿れなければ落ちる', () => {
    copy(PLAIN);
    version('2026-01-01-v2');
    const command = ['node', 'scripts/legal-wording/cli.ts'];
    expect(run(command, { ci: true }).out).not.toContain('足した文');
    const missing = run(['env', 'GITHUB_BASE_REF=main', ...command]);
    expect(missing.code).not.toBe(0);
    expect(missing.err).toContain('分岐点が見つかりません');
  });

  test('文面の定数が無くなれば落ちる', () => {
    write('copy.ts', 'export const MENU = "保存";\n');
    expect(check().err).toContain('copy.ts に POLICY がありません');
  });
});

describe('コミット前', () => {
  test('コミットする中身を検査し、作業ツリーの直しでは通さない', () => {
    copy(DETAILED);
    version('2026-01-01-v2');
    git('add', '-A');
    copy(PLAIN);
    expect(check('--staged').code).toBe(1);
    git('add', '-A');
    expect(check('--staged').code).toBe(0);
  });

  test('文面を変えないコミットでは何も出さない', () => {
    copy(PLAIN);
    version('2026-01-01-v2');
    git('add', '-A');
    git('commit', '-qm', 'policy');
    copy(PLAIN, '保存する');
    git('add', '-A');
    expect(check('--staged')).toEqual({ code: 0, out: '', err: '' });
  });
});

describe('エージェントのフック', () => {
  const hook = () =>
    run([process.execPath, 'scripts/legal-wording/hook.ts'], {
      stdin: JSON.stringify({ cwd: root, tool_input: { command: 'cat copy.ts' } }),
    }).out;

  test('文面が変わった直後に 1 度だけ案内を出し、関係の無い文言の編集では出さない', () => {
    expect(hook()).toBe('');
    copy(DETAILED);
    const context = JSON.parse(hook()).hookSpecificOutput.additionalContext;
    expect(context).toContain('「ブラウザごと」');
    expect(context).toContain('細かすぎないか。');
    copy(DETAILED, '保存する');
    expect(hook()).toBe('');
  });

  test('設定の無いリポジトリでは何もしない', () => {
    rmSync(join(root, '.config'), { recursive: true });
    copy(DETAILED);
    expect(hook()).toBe('');
  });
});
