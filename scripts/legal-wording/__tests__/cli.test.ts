/** 検査 CLI とフックを、文面を TypeScript の定数に持つ小さなリポジトリで通しで動かす。 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const SOURCE = resolve(import.meta.dir, '..');
const SKILL = '.claude/skills/legal-doc-writing/SKILL.md';
let root = '';

const run = (command: string[], options: { stdin?: string; ci?: boolean } = {}) => {
  const { GITHUB_BASE_REF: _, CI: __, ...inherited } = process.env;
  const name = { GIT_AUTHOR_NAME: 't', GIT_COMMITTER_NAME: 't' };
  const email = { GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_EMAIL: 't@example.com' };
  const env = { ...inherited, ...name, ...email };
  const result = Bun.spawnSync(command, {
    cwd: root,
    env: options.ci ? { ...env, CI: 'true' } : env,
    stdin: Buffer.from(options.stdin ?? ''),
  });
  return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() };
};
const git = (...args: string[]) => {
  const { code, err } = run(['git', ...args]);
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

const REVISION = { path: 'versions.ts', pattern: 'privacy: "([^"]*)"' };
/** `more` には、2 つ目の Markdown の文書のファイル名を渡す */
const configure = ({ constant = 'POLICY', everyChange = true, more = '' } = {}) =>
  write(
    '.config/legal-wording.json',
    JSON.stringify({
      timeZone: 'Asia/Tokyo',
      documents: [
        {
          name: 'ポリシー',
          path: 'copy.ts',
          constants: [constant],
          revision: { ...REVISION, everyChange },
        },
        ...(more ? [{ name: '規約', path: more, revision: REVISION }] : []),
      ],
    }),
  );
const commit = (message: string, date = '') => {
  git('add', '-A');
  git('commit', '-qm', message, ...(date ? ['--date', date] : []));
};

const BASE = '閲覧の情報を取得します。';
/** 今日の改訂。文面を変えた日より古くならないよう、実行した日から作る */
const TODAY = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Tokyo' }).format();
const PLAIN = '閲覧と操作の情報を取得します。';
const DETAILED = '閲覧の情報を、ブラウザごとに取得します。';

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'legal-wording-'));
  cpSync(SOURCE, join(root, 'scripts/legal-wording'), { recursive: true });
  configure();
  write(SKILL, '# スキル\n\n## 1 文ずつ確かめる\n\n細かすぎないか。\n\n## 次の節\n');
  copy(BASE);
  version('2026-01-01-v1');
  git('init', '-q', '-b', 'main');
  commit('base');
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
    expect(err).toContain('2026-01-01-v1 です');
  });

  test('版を上げた分類の言葉の文は通り、足した文と確かめ方が出る', () => {
    copy(PLAIN);
    version(`${TODAY}-v1`);
    const { code, out } = check();
    expect(code).toBe(0);
    expect(out).toContain(`ポリシー: ${PLAIN}`);
    expect(out).toContain('細かすぎないか。');
    expect(out).not.toContain('次の節');
  });

  test('CI では案内を出さず、base を辿れなければ落ちる', () => {
    copy(PLAIN);
    version(`${TODAY}-v1`);
    const command = ['node', 'scripts/legal-wording/cli.ts'];
    expect(run(command, { ci: true }).out).not.toContain('足した文');
    const missing = run(['env', 'GITHUB_BASE_REF=main', ...command]);
    expect(missing.code).not.toBe(0);
    expect(missing.err).toContain('分岐点が見つかりません');
  });

  test('文面の定数が無くなれば落ちる', () => {
    write('copy.ts', 'export const MENU = "保存";\n');
    expect(check().err).toContain('文面を読めません（文面の無い定数 POLICY）');
  });

  test('文面の定数を改名した変更でも、base の文面と比べる', () => {
    write('copy.ts', `export const TERMS = ["${PLAIN}"];\n`);
    configure({ constant: 'TERMS' });
    expect(check().err).toContain('2026-01-01-v1 です');
  });

  test('CI では PR の base と比べ、積み重ねた PR の版の上げ忘れを止める', () => {
    copy(PLAIN);
    version(`${TODAY}-v1`);
    commit('lower');
    git('update-ref', 'refs/remotes/origin/lower', 'HEAD');
    copy(`${PLAIN}送信もします。`);
    commit('upper');
    expect(check().code).toBe(0);
    const stacked = run(['env', 'GITHUB_BASE_REF=lower', 'node', 'scripts/legal-wording/cli.ts']);
    expect(stacked.err).toContain(`${TODAY}-v1 です`);
    expect(stacked.err).toContain('後ろの番号');
  });

  test('版を毎回変えない文書は、文面を変えた日より古い改訂日で落とす', () => {
    configure({ everyChange: false });
    version('2026-01-02');
    commit('base');
    git('branch', '-f', 'main', 'HEAD');
    copy(PLAIN);
    // 日本時間では改訂日と同じ 1 月 2 日
    commit('same day', '2026-01-01T20:00:00Z');
    expect(check().code).toBe(0);
    copy(`${PLAIN}送信もします。`);
    expect(check().err).toContain('2026-01-02 です');
    version('2026年1月2日');
    expect(check().err).toContain('YYYY-MM-DD で始まる値');
  });

  test('同じ日に枝番を上げた後、文面と関係の無い変更が続いても通る', () => {
    copy(PLAIN);
    version('2026-01-01-v2');
    commit('policy', '2026-01-01T03:00:00Z');
    copy(PLAIN, '保存する');
    expect(check().code).toBe(0);
    commit('menu', '2026-01-05T03:00:00Z');
    expect(check().code).toBe(0);
  });

  test('手元では origin の default branch と比べる', () => {
    git('update-ref', 'refs/remotes/origin/trunk', 'main');
    git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk');
    git('branch', '-qD', 'main');
    copy(PLAIN);
    expect(check().err).toContain('2026-01-01-v1 です');
  });

  test('新しい文書では、すべての文を足した文として出す', () => {
    configure({ more: 'terms.md' });
    write('terms.md', '新しい規約です。\n');
    const { code, out, err } = check();
    expect(code).toBe(0);
    expect(out).toContain('- 規約: 新しい規約です。');
    expect(err).toContain('確かめていません（規約）');
  });

  test('折り返しを変えただけなら、足した文を出さない', () => {
    configure({ more: 'terms.md' });
    write('terms.md', 'We collect your name and email.\n');
    commit('規約', '2026-01-02T00:00:00+09:00');
    git('branch', '-qf', 'main');
    write('terms.md', 'We collect your name\nand email.\n');
    const { code, out } = check();
    expect(code).toBe(0);
    expect(out).not.toContain('足した文');
  });

  test('比べる元の文面が無ければ、確かめていないことを伝える', () => {
    git('branch', '-qD', 'main');
    copy(PLAIN);
    const { code, out, err } = check();
    expect(code).toBe(0);
    expect(out).not.toContain('改訂日も文面に合っています');
    expect(err).toContain('確かめていません（ポリシー）');
  });

  test('比べる元の改訂日が無ければ、確かめていないことを伝える', () => {
    configure({ more: 'terms.md' });
    write('terms.md', '規約です。\n');
    git('rm', '-q', '--cached', 'versions.ts');
    git('commit', '-qm', '改訂日の無い base');
    git('branch', '-qf', 'main');
    copy(PLAIN);
    const { code, out, err } = check();
    expect(code).toBe(0);
    expect(out).toContain(PLAIN);
    expect(err).toContain('確かめていません（ポリシー・規約）');
  });

  test('改訂日の正本から値を読めなければ落とす', () => {
    write('versions.ts', 'export const V = {};\n');
    expect(check().err).toContain('改訂日か版');
    version('');
    expect(check().err).toContain('改訂日か版');
    rmSync(join(root, 'versions.ts'));
    expect(check().err).toContain('改訂日か版');
  });
});

describe('コミット前', () => {
  test('コミットする中身を検査し、作業ツリーの直しでは通さない', () => {
    copy(DETAILED);
    version(`${TODAY}-v1`);
    git('add', '-A');
    copy(PLAIN);
    expect(check('--staged').code).toBe(1);
    git('add', '-A');
    expect(check('--staged').code).toBe(0);
  });

  test('版の add し忘れを通さない', () => {
    copy(PLAIN);
    git('add', '-A');
    version(`${TODAY}-v1`);
    expect(check('--staged').err).toContain('2026-01-01-v1 です');
  });

  describe('マージ', () => {
    beforeEach(() => {
      copy(BASE, 'こちらの変更');
      commit('topic', '2026-01-01T03:00:00Z');
      git('checkout', '-q', 'main');
      copy(PLAIN);
      version('2026-01-01-v2');
      commit('main', '2026-01-01T03:00:00Z');
      git('checkout', '-q', 'topic');
      run(['git', 'merge', '--no-commit', 'main']);
    });

    test('取り込んだだけの文面には、案内も改訂日の指摘も出さない', () => {
      copy(PLAIN, 'こちらの変更');
      git('add', '-A');
      const { code, out } = check('--staged');
      expect(code).toBe(0);
      expect(out).not.toContain('足した文');
    });

    test('競合の解消で版を古い値に戻すと、コミット前も、マージした後も止める', () => {
      copy(PLAIN, 'こちらの変更');
      version('2026-01-01-v1');
      git('add', '-A');
      expect(check('--staged').err).toContain('2026-01-01-v2 から 2026-01-01-v1 に戻っています');
      commit('merge');
      expect(check().err).toContain('2026-01-01-v2 から 2026-01-01-v1 に戻っています');
    });

    test('取り込みながら変えた文面は、足した文だけを挙げて改訂日を確かめる', () => {
      copy(`${PLAIN}送信もします。`, 'こちらの変更');
      git('add', '-A');
      const { out, err } = check('--staged');
      expect(out).toContain('ポリシー: 送信もします。');
      expect(out).not.toContain(PLAIN);
      expect(err).toContain('2026-01-01-v2 です');
    });

    test('取り込みながら文面を変えたのに、版が取り込んだ値のままなら、日付が base より新しくても止める', () => {
      run(['git', 'merge', '--abort']);
      git('checkout', '-q', 'main');
      version('2026-01-02-v1');
      commit('main 2', '2026-01-02T03:00:00Z');
      git('checkout', '-q', 'topic');
      run(['git', 'merge', '--no-commit', 'main']);
      copy(`${PLAIN}送信もします。`, 'こちらの変更');
      git('add', '-A');
      expect(check('--staged').err).toContain('2026-01-02-v1 です');
      commit('merge');
      expect(check().err).toContain('2026-01-02-v1 です');
    });

    // 版の日付が base と同じなので、文面を変えた日の数え方で結果が変わる
    test('別のブランチの改訂をそのまま取り込めば、こちらで後から変えた日にかかわらず通す', () => {
      run(['git', 'merge', '--abort']);
      git('checkout', '-q', '-b', 'lower', 'main');
      copy(`${PLAIN}送信もします。`);
      version('2026-01-01-v3');
      commit('lower', '2026-01-01T03:00:00Z');
      git('checkout', '-q', 'topic');
      copy('こちらの文。', 'こちらの変更');
      commit('topic 2', '2026-01-05T03:00:00Z');
      run(['git', 'merge', '--no-commit', 'lower']);
      copy(`${PLAIN}送信もします。`, 'こちらの変更');
      version('2026-01-01-v3');
      git('add', '-A');
      expect(check('--staged')).toMatchObject({ code: 0, err: '' });
      commit('merge');
      expect(check()).toMatchObject({ code: 0, err: '' });
    });

    test('相手の改訂を捨てて自分の側で解消しても、コミット前に、マージした後と同じ指摘を出す', () => {
      copy(BASE, 'こちらの変更');
      version('2026-01-01-v1');
      git('add', '-A');
      expect(check('--staged').err).toContain('2026-01-01-v2 から 2026-01-01-v1 に戻っています');
      commit('merge');
      expect(check().err).toContain('2026-01-01-v2 から 2026-01-01-v1 に戻っています');
    });

    test('相手の文面を捨てた日に版を上げていれば、日をまたいで無関係なコミットを足しても通す', () => {
      copy(BASE, 'こちらの変更');
      version('2026-01-01-v3');
      commit('merge', '2026-01-01T03:00:00Z');
      expect(check()).toMatchObject({ code: 0, err: '' });
      write('other.txt', '関係の無い変更');
      commit('other', '2026-01-04T03:00:00Z');
      expect(check()).toMatchObject({ code: 0, err: '' });
    });

    test('文面を変えた後に、改訂の無い base を取り込んでも、変えた日は動かない', () => {
      run(['git', 'merge', '--abort']);
      git('checkout', '-q', '-B', 'topic', 'main');
      copy('こちらの文。');
      version('2026-01-01-v3');
      commit('topic', '2026-01-01T03:00:00Z');
      git('checkout', '-q', 'main');
      copy(PLAIN, '関係の無い変更');
      commit('main 2', '2026-01-03T03:00:00Z');
      git('checkout', '-q', 'topic');
      run(['git', 'merge', '--no-commit', 'main']);
      copy('こちらの文。', '関係の無い変更');
      git('add', '-A');
      expect(check('--staged')).toMatchObject({ code: 0, err: '' });
      commit('merge', '2026-01-04T03:00:00Z');
      expect(check()).toMatchObject({ code: 0, err: '' });
    });

    test('競合の解消で文面が変わったのに、枝番だけを上げた古い日付のままなら止める', () => {
      run(['git', 'merge', '--abort']);
      copy('こちらの文。', 'こちらの変更');
      commit('topic 2', '2026-01-01T03:00:00Z');
      run(['git', 'merge', '--no-commit', 'main']);
      copy(`${PLAIN}こちらの文。`, 'こちらの変更');
      version('2026-01-01-v3');
      git('add', '-A');
      expect(check('--staged').err).toContain('2026-01-01-v3 です');
      commit('merge', '2026-01-06T03:00:00Z');
      expect(check().err).toContain('2026-01-01-v3 です');
    });
  });

  test('文面を変えた後に、そのファイルを移しても、改訂した日の版なら通す', () => {
    copy(PLAIN);
    version('2026-01-01-v2');
    commit('policy', '2026-01-01T03:00:00Z');
    git('mv', 'copy.ts', 'moved.ts');
    const config = readFileSync(join(root, '.config/legal-wording.json'), 'utf8');
    write('.config/legal-wording.json', config.replace('copy.ts', 'moved.ts'));
    git('add', '-A');
    expect(check('--staged')).toEqual({ code: 0, out: '', err: '' });
    commit('move', '2026-01-02T03:00:00Z');
    expect(check()).toMatchObject({ code: 0, err: '' });
  });

  test('版だけを前の値へ戻すコミットも止める', () => {
    copy(PLAIN);
    version(`${TODAY}-v1`);
    commit('policy');
    version('2026-01-01-v1');
    git('add', '-A');
    expect(check('--staged').err).toContain('2026-01-01-v1 です');
  });

  test('文面を変えた作業に、関係の無い変更を取り込むだけなら何も出さない', () => {
    git('checkout', '-q', '-B', 'topic');
    copy(PLAIN);
    version(`${TODAY}-v1`);
    commit('policy');
    git('checkout', '-q', 'main');
    write('other.txt', '関係の無い変更');
    commit('main');
    git('checkout', '-q', 'topic');
    run(['git', 'merge', '--no-commit', 'main']);
    expect(check('--staged')).toEqual({ code: 0, out: '', err: '' });
  });

  test('一部のファイルだけのコミットでは、そのコミットに入る中身だけを見る', () => {
    write('hooks/pre-commit', '#!/bin/sh\nexec node scripts/legal-wording/cli.ts --staged\n');
    chmodSync(join(root, 'hooks/pre-commit'), 0o755);
    git('config', 'core.hooksPath', 'hooks');
    write('other.txt', '1');
    copy(DETAILED);
    git('add', '-A');
    expect(run(['git', 'commit', '-qm', 'other', 'other.txt']).code).toBe(0);
    expect(run(['git', 'commit', '-qm', 'copy', 'copy.ts']).err).toContain('「ブラウザごと」');
  });

  test('検査しても、index・object・作業ツリーを変えない', () => {
    copy(PLAIN);
    write('new.txt', '未追跡');
    git('add', 'copy.ts');
    const state = () => [
      readFileSync(join(root, '.git/index')).toString('hex'),
      run(['git', 'count-objects', '-v']).out,
      run(['git', '--no-optional-locks', 'status', '--porcelain']).out,
    ];
    const before = state();
    check('--staged');
    check();
    expect(state()).toEqual(before);
  });

  test('文面を変えないコミットでは何も出さない', () => {
    copy(PLAIN);
    version(`${TODAY}-v1`);
    commit('policy');
    copy(PLAIN, '保存する');
    git('add', '-A');
    expect(check('--staged')).toEqual({ code: 0, out: '', err: '' });
  });
});

describe('エージェントのフック', () => {
  const hook = (input: object = { cwd: root, tool_input: { command: 'cat copy.ts' } }) =>
    run([process.execPath, join(SOURCE, 'hook.ts')], { stdin: JSON.stringify(input) }).out;

  test('文面が変わった直後に 1 度だけ案内を出し、関係の無い文言の編集では出さない', () => {
    expect(hook()).toBe('');
    copy(DETAILED);
    const context = JSON.parse(hook()).hookSpecificOutput.additionalContext;
    expect(context).toContain('「ブラウザごと」');
    expect(context).toContain('細かすぎないか。');
    copy(DETAILED, '保存する');
    expect(hook()).toBe('');
  });

  test('作業場所の外のリポジトリでも、編集したファイルから辿る', () => {
    copy(DETAILED);
    const file = { cwd: tmpdir(), tool_input: { file_path: join(root, 'copy.ts') } };
    expect(hook(file)).toContain('「ブラウザごと」');
  });

  test('編集中の作業ツリーにある検査のコードは実行しない', () => {
    write('scripts/legal-wording/cli.ts', "console.log('作業ツリーのコード');");
    copy(DETAILED);
    expect(hook()).toContain('「ブラウザごと」');
  });

  test('文面を読めない間は、そのファイルを編集するたびに理由を伝える', () => {
    expect(hook()).toBe('');
    write('copy.ts', `export const POLICY = ["${BASE}", one(), two()];\n`);
    expect(hook()).toContain('one()');
    expect(hook()).toBe('');
    write('copy.ts', `export const POLICY = ["${BASE}", two()];\n`);
    expect(hook()).toContain('two()');
  });

  test('文書のファイルが無い間も、ほかの文書の変更を伝える', () => {
    configure({ more: 'terms.md' });
    expect(hook()).toContain('terms.md（規約）が検査する中身にありません');
    copy(DETAILED);
    expect(hook()).toContain('「ブラウザごと」');
  });

  test('設定の無いリポジトリでは何もしない', () => {
    rmSync(join(root, '.config'), { recursive: true });
    copy(DETAILED);
    expect(hook()).toBe('');
  });
});
