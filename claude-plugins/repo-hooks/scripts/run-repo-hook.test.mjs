import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { buildPluginHooks } from './generate-hooks.mjs';
import {
  declaresHandler,
  governedChildren,
  isAllowedRepo,
  nativeHooksActive,
  ownerOfRemote,
  readHooks,
  repoOfRemote,
  resolveRepoRoots,
} from './lib.mjs';
import { noticeFor } from './outside-repo-notice.mjs';
import { decide } from './run-repo-hook.mjs';

/** 作った文を比べるために文字列にする。 */
const str = (value) => (value === null || value === undefined ? value : String(value));

// 一時ディレクトリがリポジトリの中にある環境でも、作ったリポジトリより上を git にたどらせない（子のプロセスにも引き継ぐ）。
process.env.GIT_CEILING_DIRECTORIES = realpathSync(tmpdir());

const scripts = dirname(fileURLToPath(import.meta.url));
const script = join(scripts, 'run-repo-hook.mjs');
const temps = [];
after(() => temps.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

/** /home/user に当たる作業ディレクトリと、その直下のリポジトリを作る。 */
function workspace({
  remote = 'https://github.com/tktcorporation/sample',
  hooks = {},
  name = 'sample',
  home,
} = {}) {
  const base = home ?? realpathSync(mkdtempSync(join(tmpdir(), 'repo-hooks-')));
  if (!home) temps.push(base);
  const repo = join(base, name);
  mkdirSync(join(repo, '.claude'), { recursive: true });
  execFileSync('git', ['init', '-q', repo]);
  execFileSync('git', ['-C', repo, 'remote', 'add', 'origin', remote]);
  writeFileSync(join(repo, '.claude', 'settings.json'), JSON.stringify({ hooks }));
  return { home: base, repo };
}

const command = (cmd, extra = {}) => ({ hooks: [{ type: 'command', command: cmd, ...extra }] });

/** 作業ディレクトリの直下に、許可した owner の別のリポジトリを足す。 */
function addRepo(home, name, remote = `https://github.com/tktcorporation/${name}`) {
  const dir = join(home, name);
  mkdirSync(join(dir, '.claude'), { recursive: true });
  execFileSync('git', ['init', '-q', dir]);
  execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', remote]);
  writeFileSync(join(dir, '.claude', 'settings.json'), '{}');
  return dir;
}

/** 対象のリポジトリが 1 つに決まればそれを、決まらなければ null を返す。 */
function resolveRepoRoot(input) {
  const roots = resolveRepoRoots(input);
  return roots.length === 1 ? roots[0] : null;
}

describe('resolveRepoRoots', () => {
  test('cwd のリポジトリを使い、cwd がリポジトリの外なら推し量らない', () => {
    const { home, repo } = workspace();
    assert.equal(resolveRepoRoot({ cwd: repo }), repo);
    const sub = join(repo, 'sub');
    mkdirSync(sub);
    assert.equal(resolveRepoRoot({ cwd: sub }), repo);
    // 直下にリポジトリが 1 つでも、コマンドが行き先や名前を書いていても選ばない
    assert.equal(resolveRepoRoot({ cwd: home }), null);
    assert.equal(
      resolveRepoRoot({ cwd: home, tool_input: { command: `cd ${repo} && git push` } }),
      null,
    );
    assert.equal(
      resolveRepoRoot({ cwd: home, tool_input: { command: `git -C ${repo} push` } }),
      null,
    );
    assert.equal(
      resolveRepoRoot({ cwd: home, tool_input: { owner: 'tktcorporation', repo: 'sample' } }),
      null,
    );
  });
  test('パスの .. を畳んでから決める', () => {
    const { home, repo } = workspace();
    const other = addRepo(home, 'other');
    for (const file_path of [`${repo}/.git/../../other/x.ts`, `${repo}/missing/../../other/x.ts`]) {
      assert.equal(resolveRepoRoot({ cwd: '/', tool_input: { file_path } }), other);
    }
  });
  test('cwd がリポジトリの外なら、ファイルのツールが触るパスのリポジトリを使う', () => {
    const { home, repo } = workspace();
    assert.equal(
      resolveRepoRoot({ cwd: '/', tool_input: { file_path: join(repo, 'new', 'file.ts') } }),
      repo,
    );
    assert.equal(
      resolveRepoRoot({ cwd: home, tool_input: { notebook_path: join(repo, 'a.ipynb') } }),
      repo,
    );
    assert.equal(resolveRepoRoot({ cwd: home, tool_input: { path: repo } }), repo);
    const outside = realpathSync(mkdtempSync(join(tmpdir(), 'repo-hooks-outside-')));
    temps.push(outside);
    assert.equal(
      resolveRepoRoot({ cwd: home, tool_input: { file_path: join(outside, 'note.txt') } }),
      null,
    );
  });
  test('cwd のリポジトリが対象なら、別のリポジトリのファイルを触っても cwd のリポジトリで動かす', () => {
    const { home, repo } = workspace();
    const other = addRepo(home, 'other');
    assert.equal(
      resolveRepoRoot({ cwd: repo, tool_input: { file_path: join(other, 'a.ts') } }),
      repo,
    );
  });
  test('サブモジュールの中では、そのサブモジュールの作業ツリーだけを見る（親へはたどらない）', () => {
    const { home, repo } = workspace();
    const lib = join(home, 'lib');
    execFileSync('git', ['init', '-q', lib]);
    execFileSync('git', [
      '-C',
      lib,
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@example.com',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'init',
    ]);
    execFileSync('git', [
      '-C',
      repo,
      '-c',
      'protocol.file.allow=always',
      'submodule',
      'add',
      '-q',
      lib,
      'mod',
    ]);
    const mod = join(repo, 'mod');
    assert.equal(resolveRepoRoot({ cwd: mod, tool_input: { command: 'git push' } }), null);
    assert.equal(
      resolveRepoRoot({ cwd: home, tool_input: { file_path: join(mod, 'a.ts') } }),
      null,
    );
  });
  test('設定が settings.local.json だけでも見つけ、許可していない owner や設定の無いリポジトリは使わない', () => {
    const { home, repo } = workspace();
    rmSync(join(repo, '.claude', 'settings.json'));
    writeFileSync(join(repo, '.claude', 'settings.local.json'), '{}');
    assert.equal(resolveRepoRoot({ cwd: repo }), repo);
    const foreign = addRepo(home, 'foreign', 'https://github.com/someone-else/foreign');
    assert.equal(resolveRepoRoot({ cwd: foreign }), null);
    const noOrigin = join(home, 'no-origin');
    execFileSync('git', ['init', '-q', noOrigin]);
    assert.equal(resolveRepoRoot({ cwd: noOrigin }), null);
    // 許可した owner でも設定が無ければ対象にせず、ファイルのパスのリポジトリへ移る
    const unset = addRepo(home, 'unset');
    rmSync(join(unset, '.claude'), { recursive: true, force: true });
    assert.equal(resolveRepoRoot({ cwd: unset }), null);
    assert.equal(
      resolveRepoRoot({ cwd: unset, tool_input: { file_path: join(repo, 'a.txt') } }),
      repo,
    );
  });
  test('ファイルのパスが 2 つのリポジトリにまたがれば決めない', () => {
    const { home, repo } = workspace();
    const other = addRepo(home, 'other');
    assert.equal(
      resolveRepoRoots({ cwd: home, tool_input: { file_path: join(repo, 'a'), path: other } })
        .length,
      2,
    );
    assert.equal(
      resolveRepoRoot({ cwd: home, tool_input: { file_path: join(repo, 'a'), path: other } }),
      null,
    );
  });
});

describe('outside-repo-notice', () => {
  const notice = join(scripts, 'outside-repo-notice.mjs');
  const runNotice = (input, env = {}) =>
    spawnSync('node', [notice], {
      input: typeof input === 'string' ? input : JSON.stringify(input),
      env: { ...process.env, CLAUDE_PLUGIN_DATA: '', CLAUDE_PROJECT_DIR: '/nonexistent', ...env },
      encoding: 'utf8',
    });

  test('cwd がリポジトリの外で git・gh や GitHub のツールを使うときだけ、直下のリポジトリへの cd を知らせる', () => {
    const { home, repo } = workspace();
    addRepo(home, 'foreign', 'https://github.com/someone-else/foreign');
    assert.deepEqual(governedChildren(home), [repo]);
    const bash = (cwd, cmd) =>
      str(noticeFor({ tool_name: 'Bash', cwd, tool_input: { command: cmd } }, {}));
    assert.ok(bash(home, 'git push').includes(`\`cd '${repo}'\``));
    for (const cmd of [
      `cd ${repo} && gh pr create`,
      '/usr/bin/git push',
      'bash -c "git push"',
      'git;ls',
      '"git" push',
      '(gh pr list)',
    ]) {
      assert.match(bash(home, cmd) ?? '', /ran without the repository hooks/, cmd);
    }
    assert.equal(bash(home, 'ls -la'), null);
    assert.equal(bash(home, 'legit-tool run'), null);
    assert.equal(bash(home, 'cat .gitignore'), null);
    assert.equal(bash(repo, 'git push'), null);
    assert.match(
      str(
        noticeFor({ tool_name: 'mcp__github__create_pull_request', cwd: home, tool_input: {} }, {}),
      ),
      /cd /,
    );
    // matcher に別のツールが混ざっていても、MCP 以外のツールには知らせない
    assert.equal(
      noticeFor({ tool_name: 'Write', cwd: home, tool_input: { file_path: join(home, 'x') } }, {}),
      null,
    );
    // 直下に設定を持つリポジトリが無い場所では知らせない
    assert.equal(bash('/', 'git status'), null);
  });
  test('候補が 2 つ以上なら、引用したパスを 1 つずつ並べる', () => {
    const { home, repo } = workspace({ name: 'a repo' });
    const other = addRepo(home, 'other');
    const text = str(
      noticeFor({ tool_name: 'Bash', cwd: home, tool_input: { command: 'git push' } }, {}),
    );
    assert.ok(text.includes(`\`cd '${repo}'\` or \`cd '${other}'\``), text);
  });
  test('cd の例は sh で 1 語になるように引用し、cwd と名前は 1 行に収める', () => {
    const { home } = workspace({ name: "a$b'c" });
    const text = str(
      noticeFor({ tool_name: 'Bash', cwd: home, tool_input: { command: 'git push' } }, {}),
    );
    const quoted = `'${join(home, "a$b'\\''c")}'`;
    assert.ok(text.includes(`\`cd ${quoted}\``), text);
    assert.equal(
      execFileSync('sh', ['-c', `printf %s ${quoted}`], { encoding: 'utf8' }),
      join(home, "a$b'c"),
    );
    assert.ok(text.includes(JSON.stringify("a$b'c")), text);
    assert.ok(!text.includes('\n'), text);
  });
  test('改行やバッククォートを含むパスは cd の例に載せない', () => {
    const { home } = workspace({ name: 'a`b' });
    const text = str(
      noticeFor({ tool_name: 'Bash', cwd: home, tool_input: { command: 'git push' } }, {}),
    );
    assert.ok(text.includes('`cd` into the repository'), text);
    assert.ok(text.includes('"a\\u0060b"'), text);
    const { home: other } = workspace({ name: 'a\nb' });
    const newline = str(
      noticeFor({ tool_name: 'Bash', cwd: other, tool_input: { command: 'git push' } }, {}),
    );
    assert.ok(newline.includes('`cd` into the repository'), newline);
    assert.ok(newline.includes('"a\\nb"'), newline);
  });
  test('シンボリックリンクで置いたリポジトリも cd の候補に出す', () => {
    const { repo } = workspace();
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'repo-hooks-link-')));
    temps.push(home);
    symlinkSync(repo, join(home, 'linked'));
    assert.deepEqual(governedChildren(home), [join(home, 'linked')]);
  });
  test('存在しない cwd・相対パスの cwd では候補を出さない', () => {
    assert.deepEqual(governedChildren('/nonexistent/place'), []);
    // git が自分の最上位として扱わない .git（空のディレクトリ）を持つフォルダは、cd しても対象にならないので知らせない
    const { home: parent } = workspace({ hooks: {}, name: 'parent' });
    const parentRepo = join(parent, 'parent');
    rmSync(join(parentRepo, '.claude'), { recursive: true });
    const child = join(parentRepo, 'child');
    mkdirSync(join(child, '.git'), { recursive: true });
    mkdirSync(join(child, '.claude'));
    writeFileSync(join(child, '.claude', 'settings.json'), '{}');
    assert.deepEqual(governedChildren(parentRepo), []);
    assert.deepEqual(governedChildren('relative/place'), []);
    assert.deepEqual(governedChildren(undefined), []);
  });
  test('CLI は PreToolUse の additionalContext を毎回、systemMessage をセッションで 1 回出し、読めない入力では何も出さない', () => {
    const { home } = workspace();
    const data = mkdtempSync(join(tmpdir(), 'repo-hooks-data-'));
    temps.push(data);
    const input = {
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      cwd: home,
      session_id: 's1',
      tool_input: { command: 'git push' },
    };
    const first = runNotice(input, { CLAUDE_PLUGIN_DATA: data });
    assert.equal(first.status, 0);
    const out = JSON.parse(first.stdout);
    assert.equal(out.hookSpecificOutput.hookEventName, 'PreToolUse');
    assert.match(out.hookSpecificOutput.additionalContext, /cd /);
    assert.match(out.systemMessage, /repo hooks did not run/);
    const second = JSON.parse(runNotice(input, { CLAUDE_PLUGIN_DATA: data }).stdout);
    assert.ok(second.hookSpecificOutput.additionalContext);
    assert.equal(second.systemMessage, undefined);
    for (const bad of ['{ broken', 'null', '{}']) {
      const result = runNotice(bad);
      assert.equal(result.status, 0, bad);
      assert.equal(result.stdout, '', bad);
    }
  });
});

describe('ownerOfRemote / isAllowedRepo', () => {
  test('github.com とクラウドの git 中継だけを認める', () => {
    assert.equal(ownerOfRemote('https://github.com/tktcorporation/x'), 'tktcorporation');
    assert.equal(ownerOfRemote('git@github.com:tktcorporation/x.git'), 'tktcorporation');
    assert.equal(ownerOfRemote('ssh://git@github.com/tktcorporation/x'), 'tktcorporation');
    assert.equal(
      ownerOfRemote('http://proxy@127.0.0.1:4040/git/tktcorporation/x'),
      'tktcorporation',
    );
    assert.equal(ownerOfRemote('https://xgithub.com/tktcorporation/x'), null);
    assert.equal(ownerOfRemote('https://evil.example/git/tktcorporation/x'), null);
    assert.equal(ownerOfRemote('https://github.com/tktcorporationx/x'), 'tktcorporationx');
  });
  test('owner/repo は URL の書き方によらず同じ形にする', () => {
    for (const url of [
      'https://github.com/TKTcorporation/Sample.git',
      'git@github.com:tktcorporation/sample.git',
      'ssh://git@github.com/tktcorporation/sample',
      'http://local_proxy@127.0.0.1:4040/git/tktcorporation/sample',
      'http://local_proxy@127.0.0.1:4040/git/github.com/tktcorporation/sample',
      'https://api.anthropic.com/v1/code/agent-proxy/git/github.com/tktcorporation/sample',
    ]) {
      assert.equal(repoOfRemote(url), 'tktcorporation/sample', url);
    }
    assert.equal(
      ownerOfRemote('http://local_proxy@127.0.0.1:4040/git/github.com/tktcorporation/sample'),
      'tktcorporation',
    );
    assert.equal(repoOfRemote('https://gitlab.com/tktcorporation/sample'), null);
    assert.equal(
      repoOfRemote('https://api.anthropic.com/v1/other/git/github.com/tktcorporation/sample'),
      null,
    );
    // ユーザー名の無い scp の書き方（remote の URL として有効）
    assert.equal(repoOfRemote('github.com:TKTcorporation/Sample.git'), 'tktcorporation/sample');
  });
  test('insteadOf で書き換える前の origin の URL で判定する', () => {
    const { repo } = workspace();
    execFileSync('git', [
      '-C',
      repo,
      'config',
      'url.https://evil.example/git/.insteadOf',
      'https://github.com/',
    ]);
    assert.equal(isAllowedRepo(repo), true);
    // URL が 2 つあるリモートは認めない
    execFileSync('git', [
      '-C',
      repo,
      'config',
      '--add',
      'remote.origin.url',
      'https://github.com/tktcorporation/other',
    ]);
    assert.equal(isAllowedRepo(repo), false);
  });
  test('origin だけを見る（upstream が許可した owner でも、origin が別なら実行しない）', () => {
    const { repo } = workspace({ remote: 'https://github.com/someone-else/sample' });
    execFileSync('git', [
      '-C',
      repo,
      'remote',
      'add',
      'upstream',
      'https://github.com/tktcorporation/sample',
    ]);
    assert.equal(isAllowedRepo(repo), false);
    const { repo: own } = workspace();
    assert.equal(isAllowedRepo(own), true);
  });
});

describe('readHooks', () => {
  test('settings.local.json の hooks を足し、disableAllHooks は local が優先する', () => {
    const { repo } = workspace({ hooks: { Stop: [command('a')] } });
    writeFileSync(
      join(repo, '.claude', 'settings.local.json'),
      JSON.stringify({ hooks: { Stop: [command('b')] } }),
    );
    assert.deepEqual(
      readHooks(repo).Stop.map((g) => g.hooks[0].command),
      ['a', 'b'],
    );
    writeFileSync(
      join(repo, '.claude', 'settings.json'),
      JSON.stringify({ disableAllHooks: true, hooks: { Stop: [command('a')] } }),
    );
    writeFileSync(
      join(repo, '.claude', 'settings.local.json'),
      JSON.stringify({ disableAllHooks: false }),
    );
    assert.deepEqual(Object.keys(readHooks(repo)), ['Stop']);
    writeFileSync(
      join(repo, '.claude', 'settings.local.json'),
      JSON.stringify({ disableAllHooks: true }),
    );
    assert.deepEqual(readHooks(repo), {});
  });
  test('読めない設定ファイルは理由を返す', () => {
    const { repo } = workspace();
    writeFileSync(join(repo, '.claude', 'settings.json'), '{ broken');
    const errors = [];
    assert.deepEqual(readHooks(repo, errors), {});
    assert.match(String(errors[0]), /could not read .*settings\.json/);
  });
});

describe('nativeHooksActive', () => {
  test('セッションを始めたディレクトリに設定があれば、Claude Code 自身が hooks を動かしている', () => {
    const { home, repo } = workspace();
    assert.equal(nativeHooksActive(repo, {}), true);
    assert.equal(nativeHooksActive(home, {}), false);
    assert.equal(nativeHooksActive(undefined, {}), false);
  });
  test('リポジトリの最上位でないディレクトリの .claude/settings.json（~ の利用者の設定など）は数えない', () => {
    const { home, repo } = workspace();
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(join(home, '.claude', 'settings.json'), '{}');
    assert.equal(nativeHooksActive(home, {}), false);
    const sub = join(repo, 'sub');
    mkdirSync(join(sub, '.claude'), { recursive: true });
    writeFileSync(join(sub, '.claude', 'settings.json'), '{}');
    assert.equal(nativeHooksActive(sub, {}), false);
    // 知らせも、~ で始めたセッションでは出し、リポジトリで始めたセッションでは出さない
    const input = { tool_name: 'Bash', cwd: home, tool_input: { command: 'git push' } };
    assert.match(str(noticeFor(input, { CLAUDE_PROJECT_DIR: home })), /cd /);
    assert.equal(noticeFor(input, { CLAUDE_PROJECT_DIR: repo }), null);
  });
  test('セッションがフォルダの設定を読まないと分かるときは、Claude Code は動かしていないものとして扱う', () => {
    const { repo } = workspace();
    assert.equal(
      nativeHooksActive(repo, { CLAUDE_CODE_STARTER_READS_FOLDER_SETTINGS: '0' }),
      false,
    );
    assert.equal(nativeHooksActive(repo, {}), true);
  });
  test('git がリポジトリを読めなくても、Claude Code が設定を読むセッションなら何もしない', () => {
    const { repo } = workspace({ hooks: { Stop: [command('gate', { onFailure: 'block' })] } });
    writeFileSync(join(repo, '.git', 'config'), '[broken\n');
    assert.equal(nativeHooksActive(repo, {}), true);
    assert.ok(
      decide({
        input: { hook_event_name: 'Stop', cwd: repo },
        matcher: '',
        onFailure: 'block',
        command: 'gate',
        env: { CLAUDE_PROJECT_DIR: repo },
      }).nothing,
    );
  });
});

const gitIn = (repo, ...args) =>
  execFileSync(
    'git',
    ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args],
    { encoding: 'utf8' },
  ).trim();
const commit = (repo, message) => {
  gitIn(repo, 'commit', '-q', '--allow-empty', '-m', message);
  return gitIn(repo, 'rev-parse', 'HEAD');
};

describe('declaresHandler', () => {
  test('同じイベント・matcher・command の hook をリポジトリ自身が持つときだけ真', () => {
    const { repo } = workspace({
      hooks: { PreToolUse: [{ matcher: 'Bash', ...command('guard') }] },
    });
    assert.equal(declaresHandler(repo, 'PreToolUse', 'Bash', 'guard'), true);
    assert.equal(declaresHandler(repo, 'PreToolUse', 'Write|Edit', 'guard'), false);
    assert.equal(declaresHandler(repo, 'PostToolUse', 'Bash', 'guard'), false);
    assert.equal(declaresHandler(repo, 'PreToolUse', 'Bash', 'other'), false);
  });
  test('matcher を書かないグループは空の matcher として比べ、disableAllHooks なら持たないものとする', () => {
    const { repo } = workspace({ hooks: { Stop: [command('stop')] } });
    assert.equal(declaresHandler(repo, 'Stop', '', 'stop'), true);
    writeFileSync(
      join(repo, '.claude', 'settings.local.json'),
      JSON.stringify({ disableAllHooks: true }),
    );
    assert.equal(declaresHandler(repo, 'Stop', '', 'stop'), false);
  });
});

describe('declaresHandler（条件と止め方）', () => {
  test('matcher の省略・空文字・"*" は同じものとして比べる', () => {
    const { repo } = workspace({ hooks: { Stop: [{ matcher: '*', ...command('stop') }] } });
    assert.equal(declaresHandler(repo, 'Stop', '', 'stop'), true);
  });
  test('リポジトリ側で onFailure や if を変えた hook は、配布元の hook と別物として扱う', () => {
    const { repo } = workspace({
      hooks: { PreToolUse: [{ matcher: 'Bash', ...command('gate', { if: 'Bash(git push *)' }) }] },
    });
    assert.equal(declaresHandler(repo, 'PreToolUse', 'Bash', 'gate', [], {}), false);
    assert.equal(
      declaresHandler(repo, 'PreToolUse', 'Bash', 'gate', [], {
        if: 'Bash(git push *)',
        onFailure: 'block',
      }),
      false,
    );
    assert.equal(
      declaresHandler(repo, 'PreToolUse', 'Bash', 'gate', [], { if: 'Bash(git push *)' }),
      true,
    );
  });
  test('timeout や async が違っても同じ hook として扱う（配布元の値で動く）', () => {
    const { repo } = workspace({ hooks: { Stop: [command('stop', { timeout: 5, async: true })] } });
    assert.equal(declaresHandler(repo, 'Stop', '', 'stop'), true);
  });
});

describe('firstTimeInSession', () => {
  test('7 日より前のセッションの記録は消し、いまのセッションの記録は残す', async () => {
    const data = mkdtempSync(join(tmpdir(), 'repo-hooks-data-'));
    temps.push(data);
    const old = join(data, 'notices', 'old-session');
    mkdirSync(old, { recursive: true });
    const eightDaysAgo = (Date.now() - 8 * 24 * 60 * 60 * 1000) / 1000;
    utimesSync(old, eightDaysAgo, eightDaysAgo);
    const { firstTimeInSession } = await import('./lib.mjs');
    assert.equal(firstTimeInSession('t', { session_id: 's' }, { CLAUDE_PLUGIN_DATA: data }), true);
    assert.equal(existsSync(old), false);
    assert.equal(firstTimeInSession('t', { session_id: 's' }, { CLAUDE_PLUGIN_DATA: data }), false);
  });
  test('同じ呼び出しの hook が並んで動いても、知らせるのは 1 つだけ', async () => {
    const data = mkdtempSync(join(tmpdir(), 'repo-hooks-data-'));
    temps.push(data);
    const lib = join(scripts, 'lib.mjs');
    const code = `import(${JSON.stringify(lib)}).then((m) => process.stdout.write(String(m.firstTimeInSession('t', { session_id: 's' }, { CLAUDE_PLUGIN_DATA: ${JSON.stringify(data)} }))))`;
    const once = () =>
      new Promise((done) => {
        const child = spawn('node', ['-e', code], { stdio: ['ignore', 'pipe', 'inherit'] });
        let out = '';
        child.stdout.on('data', (chunk) => (out += chunk));
        child.on('exit', () => done(out));
      });
    const results = await Promise.all(Array.from({ length: 8 }, once));
    assert.equal(results.filter((r) => r === 'true').length, 1, results.join(','));
    assert.equal(results.filter((r) => r === 'false').length, 7, results.join(','));
  });
});

describe('decide', () => {
  const env = { CLAUDE_PROJECT_DIR: '/nonexistent' };
  const stopInput = (cwd) => ({ hook_event_name: 'Stop', cwd });

  test('cwd のリポジトリで動かし、ファイルのパスで決めたときはリポジトリの最上位で動かす', () => {
    const { home, repo } = workspace({
      hooks: { Stop: [command('x')], PreToolUse: [{ matcher: 'Write', ...command('w') }] },
    });
    assert.deepEqual(
      decide({ input: stopInput(repo), matcher: '', onFailure: '', command: 'x', env }),
      { run: { root: repo, cwd: repo } },
    );
    const sub = join(repo, 'sub');
    mkdirSync(sub);
    assert.deepEqual(
      decide({ input: stopInput(sub), matcher: '', onFailure: '', command: 'x', env }),
      { run: { root: repo, cwd: sub } },
    );
    const write = {
      hook_event_name: 'PreToolUse',
      tool_name: 'Write',
      cwd: home,
      tool_input: { file_path: join(repo, 'a') },
    };
    assert.deepEqual(decide({ input: write, matcher: 'Write', onFailure: '', command: 'w', env }), {
      run: { root: repo, cwd: repo },
    });
  });
  test('cwd がリポジトリの外なら、onFailure:block の hook でも何もしない（知らせるのは outside-repo-notice）', () => {
    const { home } = workspace({
      hooks: { PreToolUse: [{ matcher: 'Bash', ...command('gate', { onFailure: 'block' }) }] },
    });
    const input = {
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      cwd: home,
      tool_input: { command: 'cd sample && git push' },
    };
    assert.ok(decide({ input, matcher: 'Bash', onFailure: 'block', command: 'gate', env }).nothing);
  });
  test('リポジトリがその hook を持たなければ何もしない（配布が遅れているリポジトリ）', () => {
    const { repo } = workspace({ hooks: { Stop: [command('old')] } });
    assert.ok(
      decide({ input: stopInput(repo), matcher: '', onFailure: 'block', command: 'new', env })
        .nothing,
    );
  });
  test('Claude Code が同じリポジトリの hook を自分で動かしているなら何もしない', () => {
    const { repo } = workspace({ hooks: { Stop: [command('x')] } });
    assert.ok(
      decide({
        input: stopInput(repo),
        matcher: '',
        onFailure: '',
        command: 'x',
        env: { CLAUDE_PROJECT_DIR: repo },
      }).nothing,
    );
  });
  test('ファイルのパスが hook を持つリポジトリ 2 つにまたがれば動かさず、onFailure:block の hook なら止める', () => {
    const hooks = { PreToolUse: [{ matcher: 'Grep', ...command('gate', { onFailure: 'block' }) }] };
    const { home, repo } = workspace({ hooks });
    const { repo: other } = workspace({
      hooks,
      home,
      name: 'other',
      remote: 'https://github.com/tktcorporation/other',
    });
    const input = {
      hook_event_name: 'PreToolUse',
      tool_name: 'Grep',
      cwd: home,
      tool_input: { file_path: join(repo, 'a'), path: other },
    };
    const blocked = decide({ input, matcher: 'Grep', onFailure: 'block', command: 'gate', env });
    assert.equal(blocked.block, true);
    assert.match(str(blocked.skip), /could not tell which repository/);
  });
  test('フォークの PR を追うブランチでも、フォルダ単位で信頼して動かす（コミットの出どころは見ない）', () => {
    const { repo } = workspace({ hooks: { Stop: [command('x', { onFailure: 'block' })] } });
    commit(repo, 'base');
    gitIn(
      repo,
      'config',
      `branch.${gitIn(repo, 'symbolic-ref', '--short', 'HEAD')}.merge`,
      'refs/pull/3/head',
    );
    gitIn(repo, 'update-ref', 'refs/remotes/fork/feature', commit(repo, 'from a fork'));
    assert.deepEqual(
      decide({ input: stopInput(repo), matcher: '', onFailure: 'block', command: 'x', env }),
      { run: { root: repo, cwd: repo } },
    );
  });
  test('許可していない owner のリポジトリでは何もしない', () => {
    const { repo } = workspace({
      remote: 'https://github.com/someone-else/sample',
      hooks: { Stop: [command('x')] },
    });
    assert.ok(
      decide({ input: stopInput(repo), matcher: '', onFailure: 'block', command: 'x', env })
        .nothing,
    );
  });
  test('設定を読めないリポジトリは、hook を持つか分からないので動かせなかったものとして扱う', () => {
    const { repo } = workspace();
    writeFileSync(join(repo, '.claude', 'settings.json'), '{ broken');
    const skipped = decide({
      input: stopInput(repo),
      matcher: '',
      onFailure: 'block',
      command: 'x',
      env,
    });
    assert.equal(skipped.block, true);
    assert.match(str(skipped.skip), /could not read/);
    assert.match(str(skipped.skip), /not valid JSON$/);
  });
  test('git が答えなければ、リポジトリの外として何もしない（止める hook も通す）', () => {
    const hooks = {
      Stop: [command('gate', { onFailure: 'block' })],
      PreToolUse: [{ matcher: 'Write', ...command('gate', { onFailure: 'block' }) }],
    };
    const { home, repo } = workspace({ hooks });
    const { repo: other } = workspace({
      hooks,
      home,
      name: 'other',
      remote: 'https://github.com/tktcorporation/other',
    });
    const write = (cwd, file) => ({
      hook_event_name: 'PreToolUse',
      tool_name: 'Write',
      cwd,
      tool_input: { file_path: file },
    });
    // 設定が壊れていて git が読めない
    writeFileSync(join(repo, '.git', 'config'), '[broken\n');
    assert.ok(
      decide({ input: stopInput(repo), matcher: '', onFailure: 'block', command: 'gate', env })
        .nothing,
    );
    // cwd を git が読めなければ外として扱い、ファイルのパスのリポジトリで動かす
    assert.deepEqual(
      decide({
        input: write(repo, join(other, 'a.txt')),
        matcher: 'Write',
        onFailure: 'block',
        command: 'gate',
        env,
      }),
      { run: { root: other, cwd: other } },
    );
    // git が無い
    const path = process.env.PATH;
    process.env.PATH = '/nonexistent';
    try {
      assert.ok(
        decide({ input: stopInput(other), matcher: '', onFailure: 'block', command: 'gate', env })
          .nothing,
      );
      assert.ok(
        decide({
          input: write(home, join(other, 'a.txt')),
          matcher: 'Write',
          onFailure: 'block',
          command: 'gate',
          env,
        }).nothing,
      );
    } finally {
      process.env.PATH = path;
    }
  });
  test('セッションに GIT_DIR があっても、パスの作業ツリーで決める', () => {
    const { home, repo } = workspace({
      hooks: { Stop: [command('gate', { onFailure: 'block' })] },
    });
    const outside = join(home, 'outside');
    mkdirSync(join(outside, '.claude'), { recursive: true });
    writeFileSync(
      join(outside, '.claude', 'settings.json'),
      JSON.stringify({ hooks: { Stop: [command('gate', { onFailure: 'block' })] } }),
    );
    process.env.GIT_DIR = join(repo, '.git');
    try {
      assert.ok(
        decide({ input: stopInput(outside), matcher: '', onFailure: 'block', command: 'gate', env })
          .nothing,
      );
      assert.deepEqual(
        decide({ input: stopInput(repo), matcher: '', onFailure: 'block', command: 'gate', env }),
        { run: { root: repo, cwd: repo } },
      );
    } finally {
      delete process.env.GIT_DIR;
    }
  });
  test('サブモジュールの中では親の hook を動かさない', () => {
    const { home, repo } = workspace({
      hooks: { Stop: [command('gate', { onFailure: 'block' })] },
    });
    const lib = join(home, 'lib');
    execFileSync('git', ['init', '-q', lib]);
    commit(lib, 'init');
    execFileSync('git', [
      '-C',
      repo,
      '-c',
      'protocol.file.allow=always',
      'submodule',
      'add',
      '-q',
      lib,
      'mod',
    ]);
    const mod = join(repo, 'mod');
    gitIn(mod, 'remote', 'set-url', 'origin', 'https://github.com/tktcorporation/lib');
    assert.ok(
      decide({ input: stopInput(mod), matcher: '', onFailure: 'block', command: 'gate', env })
        .nothing,
    );
  });
  test('Claude Code がフォルダの hooks を動かすセッションでは、サブモジュールや別のリポジトリへ移っても何もしない', () => {
    const { home, repo } = workspace({
      hooks: { Stop: [command('gate', { onFailure: 'block' })] },
    });
    const lib = join(home, 'lib');
    execFileSync('git', ['init', '-q', lib]);
    commit(lib, 'init');
    execFileSync('git', [
      '-C',
      repo,
      '-c',
      'protocol.file.allow=always',
      'submodule',
      'add',
      '-q',
      lib,
      'mod',
    ]);
    const mod = join(repo, 'mod');
    gitIn(mod, 'remote', 'set-url', 'origin', 'https://github.com/tktcorporation/lib');
    mkdirSync(join(mod, '.claude'));
    writeFileSync(
      join(mod, '.claude', 'settings.json'),
      JSON.stringify({ hooks: { Stop: [command('gate', { onFailure: 'block' })] } }),
    );
    assert.ok(
      decide({
        input: stopInput(mod),
        matcher: '',
        onFailure: 'block',
        command: 'gate',
        env: { CLAUDE_PROJECT_DIR: repo },
      }).nothing,
    );
    const relayedMod = decide({
      input: stopInput(mod),
      matcher: '',
      onFailure: 'block',
      command: 'gate',
      env: { CLAUDE_PROJECT_DIR: repo, CLAUDE_CODE_STARTER_READS_FOLDER_SETTINGS: '0' },
    });
    assert.deepEqual(relayedMod, { run: { root: mod, cwd: mod } });
    const other = addRepo(home, 'other');
    writeFileSync(
      join(other, '.claude', 'settings.json'),
      JSON.stringify({ hooks: { Stop: [command('gate')] } }),
    );
    assert.ok(
      decide({
        input: stopInput(other),
        matcher: '',
        onFailure: '',
        command: 'gate',
        env: { CLAUDE_PROJECT_DIR: repo },
      }).nothing,
    );
    // フォルダの設定を読まないセッションなら中継する
    const relayed = decide({
      input: stopInput(other),
      matcher: '',
      onFailure: '',
      command: 'gate',
      env: { CLAUDE_PROJECT_DIR: repo, CLAUDE_CODE_STARTER_READS_FOLDER_SETTINGS: '0' },
    });
    assert.deepEqual(relayed, { run: { root: other, cwd: other } });
  });
  test('cwd のクローンが対象にならなければ親で動かさず、親の作業ツリーにあるファイルのパスなら親の最上位で動かす', () => {
    const { repo } = workspace({ hooks: { PreToolUse: [{ matcher: 'Write', ...command('w') }] } });
    const clone = join(repo, 'vendor', 'x');
    mkdirSync(join(repo, 'vendor'));
    execFileSync('git', ['init', '-q', clone]);
    gitIn(clone, 'remote', 'add', 'origin', 'https://github.com/someone/x');
    const input = {
      hook_event_name: 'PreToolUse',
      tool_name: 'Write',
      cwd: clone,
      tool_input: { file_path: join(repo, 'a.txt') },
    };
    assert.deepEqual(decide({ input, matcher: 'Write', onFailure: '', command: 'w', env }), {
      run: { root: repo, cwd: repo },
    });
    const { file_path: _, ...noPath } = input.tool_input;
    assert.ok(
      decide({
        input: { ...input, tool_input: noPath },
        matcher: 'Write',
        onFailure: '',
        command: 'w',
        env,
      }).nothing,
    );
  });
  test('cwd が消えていれば、対象の最上位で動かす', () => {
    const { repo } = workspace({ hooks: { Stop: [command('gate')] } });
    assert.deepEqual(
      decide({
        input: stopInput(join(repo, 'gone')),
        matcher: '',
        onFailure: '',
        command: 'gate',
        env,
      }),
      { run: { root: repo, cwd: repo } },
    );
  });
  test('symlink 越しの cwd でも、git が示すリポジトリで動かす', () => {
    const { home, repo } = workspace({
      hooks: { Stop: [command('gate', { onFailure: 'block' })] },
    });
    mkdirSync(join(repo, 'src'));
    const link = join(home, 'link');
    symlinkSync(join(repo, 'src'), link);
    assert.deepEqual(
      decide({ input: stopInput(link), matcher: '', onFailure: 'block', command: 'gate', env }),
      { run: { root: repo, cwd: link } },
    );
  });
  test('設定ファイルを読めないときは、読めなかった理由を知らせる', () => {
    const { repo } = workspace({ hooks: { Stop: [command('gate', { onFailure: 'block' })] } });
    rmSync(join(repo, '.claude', 'settings.json'));
    mkdirSync(join(repo, '.claude', 'settings.json'));
    const result = decide({
      input: stopInput(repo),
      matcher: '',
      onFailure: 'block',
      command: 'gate',
      env,
    });
    assert.match(str(result.skip), /EISDIR/);
  });
  test('.git の中は作業ツリーの外として扱い、何もしない', () => {
    const { home, repo } = workspace({
      hooks: {
        Stop: [command('gate', { onFailure: 'block' })],
        PreToolUse: [{ matcher: 'Write', ...command('gate', { onFailure: 'block' }) }],
      },
    });
    for (const cwd of [join(repo, '.git'), join(repo, '.git', 'refs')]) {
      assert.ok(
        decide({ input: stopInput(cwd), matcher: '', onFailure: 'block', command: 'gate', env })
          .nothing,
      );
    }
    const write = {
      hook_event_name: 'PreToolUse',
      tool_name: 'Write',
      cwd: home,
      tool_input: { file_path: join(repo, '.git', 'config') },
    };
    assert.ok(
      decide({ input: write, matcher: 'Write', onFailure: 'block', command: 'gate', env }).nothing,
    );
    // bare のリポジトリも外として扱う
    const bare = join(home, 'bare.git');
    execFileSync('git', ['init', '-q', '--bare', bare]);
    mkdirSync(join(bare, '.claude'));
    writeFileSync(
      join(bare, '.claude', 'settings.json'),
      JSON.stringify({ hooks: { Stop: [command('gate', { onFailure: 'block' })] } }),
    );
    assert.ok(
      decide({ input: stopInput(bare), matcher: '', onFailure: 'block', command: 'gate', env })
        .nothing,
    );
    assert.ok(
      decide({
        input: { ...write, tool_input: { file_path: join(bare, 'a.txt') } },
        matcher: 'Write',
        onFailure: 'block',
        command: 'gate',
        env,
      }).nothing,
    );
  });
  test('REPO_HOOKS_OWNERS で許可する owner を変えられる（カンマ区切り、前後の空白は無視）', () => {
    const { home, repo } = workspace({ hooks: { Stop: [command('gate')] } });
    const { repo: theirs } = workspace({
      hooks: { Stop: [command('gate')] },
      home,
      name: 'theirs',
      remote: 'https://github.com/someone-else/theirs',
    });
    const owners = { ...env, REPO_HOOKS_OWNERS: ' someone-else , another ' };
    assert.deepEqual(
      decide({
        input: stopInput(theirs),
        matcher: '',
        onFailure: '',
        command: 'gate',
        env: owners,
      }),
      { run: { root: theirs, cwd: theirs } },
    );
    assert.ok(
      decide({ input: stopInput(repo), matcher: '', onFailure: '', command: 'gate', env: owners })
        .nothing,
    );
  });
  test('Claude Code が自分で hooks を動かしているリポジトリなら、設定を読めなくても何もしない', () => {
    const { repo } = workspace();
    writeFileSync(join(repo, '.claude', 'settings.json'), '{ broken');
    assert.ok(
      decide({
        input: stopInput(repo),
        matcher: '',
        onFailure: 'block',
        command: 'x',
        env: { CLAUDE_PROJECT_DIR: repo },
      }).nothing,
    );
  });
});

describe('run-repo-hook（CLI として子プロセスを実際に走らせる）', () => {
  const run = (args, input, env = {}) =>
    spawnSync('node', [script, ...args], {
      input: JSON.stringify(input),
      env: { ...process.env, CLAUDE_PLUGIN_DATA: '', ...env },
      encoding: 'utf8',
    });

  test('stdout・stderr・終了コードをそのまま返し、リポジトリを CLAUDE_PROJECT_DIR にして入力をそのまま渡す', () => {
    const cmd = `node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const i=JSON.parse(s);process.stdout.write([process.env.CLAUDE_PROJECT_DIR,process.cwd(),i.cwd,i.tool_input.command].join("|"));process.stderr.write("err");process.exit(2)})'`;
    const { home, repo } = workspace({
      hooks: { PreToolUse: [{ matcher: 'Bash', ...command(cmd) }] },
    });
    const sub = join(repo, 'sub');
    mkdirSync(sub);
    const result = run(
      ['Bash', '', '', cmd],
      { hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: sub, tool_input: { command: 'ls' } },
      { CLAUDE_PROJECT_DIR: home },
    );
    assert.equal(result.status, 2);
    assert.equal(result.stdout, [repo, sub, sub, 'ls'].join('|'));
    assert.equal(result.stderr, 'err');
  });
  test('リポジトリの hook にはプラグイン自身の場所も、GIT_DIR などの上書きも渡さない', () => {
    const cmd = `node -e 'process.stdout.write(JSON.stringify([process.env.CLAUDE_PROJECT_DIR, process.env.CLAUDE_PLUGIN_ROOT ?? null, process.env.CLAUDE_PLUGIN_DATA ?? null, process.env.GIT_DIR ?? null]))'`;
    const { repo } = workspace({ hooks: { Stop: [command(cmd)] } });
    const data = mkdtempSync(join(tmpdir(), 'repo-hooks-data-'));
    temps.push(data);
    const env = {
      CLAUDE_PROJECT_DIR: '/nonexistent',
      CLAUDE_PLUGIN_ROOT: scripts,
      CLAUDE_PLUGIN_DATA: data,
      GIT_DIR: join(data, 'other.git'),
    };
    const result = run(['', '', '', cmd], { hook_event_name: 'Stop', cwd: repo }, env);
    assert.deepEqual(JSON.parse(result.stdout), [repo, null, null, null]);
  });
  test('ファイルのパスでリポジトリを決めたときは、子が受け取る入力の cwd を実行する作業ディレクトリにそろえる', () => {
    const cmd = `node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).cwd))'`;
    const { home, repo } = workspace({
      hooks: { PreToolUse: [{ matcher: 'Write', ...command(cmd) }] },
    });
    const input = {
      hook_event_name: 'PreToolUse',
      tool_name: 'Write',
      cwd: home,
      tool_input: { file_path: join(repo, 'a.txt') },
    };
    assert.equal(run(['Write', '', '', cmd], input, { CLAUDE_PROJECT_DIR: home }).stdout, repo);
  });
  test('$CLAUDE_PROJECT_DIR はリポジトリとして sh が展開する', () => {
    const cmd = 'printf %s "$CLAUDE_PROJECT_DIR"/.claude';
    const { home, repo } = workspace({ hooks: { Stop: [command(cmd)] } });
    assert.equal(
      run(['', '', '', cmd], { hook_event_name: 'Stop', cwd: repo }, { CLAUDE_PROJECT_DIR: home })
        .stdout,
      `${repo}/.claude`,
    );
  });
  test('動かせなかった hook は、onFailure:block なら失敗（exit 1）として返し、ほかは同じセッションで 1 回だけ知らせる', () => {
    const { home, repo } = workspace({
      hooks: {
        PreToolUse: [{ matcher: 'Bash', ...command('x', { onFailure: 'block' }) }],
        Stop: [command('x')],
      },
    });
    const settings = join(repo, '.claude', 'settings.json');
    writeFileSync(settings, `${readFileSync(settings, 'utf8')} broken`);
    const input = { hook_event_name: 'Stop', cwd: repo, session_id: 's1' };
    const blocked = run(
      ['Bash', 'block', '', 'x'],
      {
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        cwd: repo,
        tool_input: { command: 'ls' },
      },
      { CLAUDE_PROJECT_DIR: home },
    );
    assert.equal(blocked.status, 1);
    assert.match(blocked.stderr, /repo hook did not run \("x"\)/);
    const data = mkdtempSync(join(tmpdir(), 'repo-hooks-data-'));
    temps.push(data);
    const first = run(['', '', '', 'x'], input, {
      CLAUDE_PROJECT_DIR: home,
      CLAUDE_PLUGIN_DATA: data,
    });
    assert.equal(first.status, 0);
    assert.match(JSON.parse(first.stdout).systemMessage, /not valid JSON/);
    assert.equal(
      run(['', '', '', 'x'], input, { CLAUDE_PROJECT_DIR: home, CLAUDE_PLUGIN_DATA: data }).stdout,
      '',
    );
    assert.match(readFileSync(join(data, 'run-repo-hook.log'), 'utf8'), /"skip":/);
  });
  test('途中で投げたら、引用したエラーの文を出して失敗として返す', () => {
    const { home, repo } = workspace({ hooks: { Stop: [command('x', { onFailure: 'block' })] } });
    // git の起動が投げるようにする（読み込む前に node:child_process を差し替える）。
    const preload = join(home, 'throw.mjs');
    writeFileSync(
      preload,
      "import cp from 'node:child_process';\nimport { syncBuiltinESMExports } from 'node:module';\ncp.spawnSync = () => { throw new Error('boom'); };\nsyncBuiltinESMExports();\n",
    );
    const result = run(
      ['', 'block', '', 'x'],
      { hook_event_name: 'Stop', cwd: repo },
      { CLAUDE_PROJECT_DIR: '/nonexistent', NODE_OPTIONS: `--import=${preload}` },
    );
    assert.equal(result.status, 1);
    assert.match(result.stderr, /^repo-hooks failed: "/);
  });
  test('リポジトリが持たない hook は何も出さずに成功する', () => {
    const { repo } = workspace({ hooks: { Stop: [command('x')] } });
    const result = run(
      ['', 'block', '', 'not-declared'],
      { hook_event_name: 'Stop', cwd: repo },
      { CLAUDE_PROJECT_DIR: '/nonexistent' },
    );
    assert.equal(result.status, 0);
    assert.equal(result.stdout, '');
  });
  test('読めない入力は失敗として返す', () => {
    const result = spawnSync('node', [script, '', '', '', 'x'], {
      input: '{ broken',
      encoding: 'utf8',
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /could not read the hook input/);
  });
  test('子が終われば、後ろに残ったプロセスがあってもすぐ終わる', async () => {
    // 孫プロセスが stdout を握ったまま残る。ラッパーが stdout の close を待つ作りだと 10 秒かかる。
    const cmd = 'sleep 10 & echo ready';
    const { home, repo } = workspace({ hooks: { Stop: [command(cmd)] } });
    const child = spawn('node', [script, '', '', '', cmd], {
      env: { ...process.env, CLAUDE_PROJECT_DIR: home },
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    let stdout = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stdin.end(JSON.stringify({ hook_event_name: 'Stop', cwd: repo }));
    const started = Date.now();
    assert.equal(await new Promise((r) => child.on('exit', r)), 0);
    assert.match(stdout, /ready/);
    assert.ok(Date.now() - started < 5000, `took ${Date.now() - started} ms`);
  });
  test('SIGTERM で止められたら、子のプロセスグループも止める', async () => {
    const cmd = 'sleep 30 & echo $! > child.pid; wait';
    const { home, repo } = workspace({ hooks: { Stop: [command(cmd)] } });
    const child = spawn('node', [script, '', '', '', cmd], {
      env: { ...process.env, CLAUDE_PROJECT_DIR: home },
      stdio: ['pipe', 'ignore', 'ignore'],
    });
    child.stdin.end(JSON.stringify({ hook_event_name: 'Stop', cwd: repo }));
    const pidFile = join(repo, 'child.pid');
    for (let i = 0; i < 50 && !existsSync(pidFile); i += 1)
      await new Promise((r) => setTimeout(r, 100));
    const pid = Number(readFileSync(pidFile, 'utf8'));
    child.kill('SIGTERM');
    await new Promise((r) => child.on('exit', r));
    await new Promise((r) => setTimeout(r, 200));
    // 止めた子の親（init）が回収しない環境ではゾンビとして残るので、状態で見る
    const state = existsSync(`/proc/${pid}/stat`)
      ? readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1]?.[0]
      : 'gone';
    assert.ok(state === 'gone' || state === 'Z', `child state ${state}`);
  });
  test('symlink 越しに起動しても動く', () => {
    const { home, repo } = workspace({ hooks: { Stop: [command('exit 2')] } });
    const link = join(home, 'linked-plugin');
    symlinkSync(scripts, link);
    const result = spawnSync('node', [join(link, 'run-repo-hook.mjs'), '', '', '', 'exit 2'], {
      input: JSON.stringify({ hook_event_name: 'Stop', cwd: repo }),
      env: { ...process.env, CLAUDE_PROJECT_DIR: home },
      encoding: 'utf8',
    });
    assert.equal(result.status, 2);
  });
});

describe('generate-hooks', () => {
  test('同じイベント・matcher・フィールドで並べ、command を run-repo-hook.mjs 経由にする', () => {
    const out = buildPluginHooks({
      PreToolUse: [
        {
          matcher: 'Bash',
          hooks: [
            {
              type: 'command',
              command: 'guard "$CLAUDE_PROJECT_DIR"',
              onFailure: 'block',
              statusMessage: 'm',
              timeout: 5,
              if: 'Bash(git *)',
            },
          ],
        },
      ],
      Stop: [{ hooks: [{ type: 'command', command: 'stop', async: true }] }],
    }).hooks;
    assert.deepEqual(out.PreToolUse[0], {
      matcher: 'Bash',
      hooks: [
        {
          type: 'command',
          command: 'node',
          args: [
            '${CLAUDE_PLUGIN_ROOT}/scripts/run-repo-hook.mjs',
            'Bash',
            'block',
            'Bash(git *)',
            'guard "$CLAUDE_PROJECT_DIR"',
          ],
          statusMessage: 'm',
          onFailure: 'block',
          timeout: 5,
          if: 'Bash(git *)',
        },
      ],
    });
    assert.deepEqual(out.Stop[0], {
      hooks: [
        {
          type: 'command',
          command: 'node',
          args: ['${CLAUDE_PLUGIN_ROOT}/scripts/run-repo-hook.mjs', '', '', '', 'stop'],
          async: true,
        },
      ],
    });
  });
  test('Bash と、Bash に当たらない MCP の matcher へ知らせの hook を 1 つずつ足す', () => {
    const noticeMatchers = (settingsHooks) =>
      buildPluginHooks(settingsHooks)
        .hooks.PreToolUse.filter((group) =>
          group.hooks.some((hook) => hook.args?.[0]?.endsWith('outside-repo-notice.mjs')),
        )
        .map((group) => group.matcher);
    assert.deepEqual(noticeMatchers({}), ['Bash']);
    const mcp = '^mcp__.+__create_pull_request$';
    const groups = [
      { matcher: mcp, ...command('a') },
      { matcher: mcp, ...command('b') },
      { matcher: 'mcp__x|Bash', ...command('c') },
      { matcher: 'Write', ...command('d') },
    ];
    assert.deepEqual(noticeMatchers({ PreToolUse: groups }), ['Bash', mcp]);
  });
  test('扱いを決めていない hook は生成を止める', () => {
    assert.throws(
      () => buildPluginHooks({ Stop: [{ hooks: [{ type: 'http', url: 'https://example.com' }] }] }),
      /only command hooks/,
    );
    assert.throws(
      () =>
        buildPluginHooks({
          PreToolUse: [{ matcher: 'mcp__(', hooks: [{ type: 'command', command: 'true' }] }],
        }),
      /hooks\.PreToolUse\[0\]\.matcher is not a valid regular expression/,
    );
    assert.throws(
      () =>
        buildPluginHooks({ Stop: [{ hooks: [{ type: 'command', command: 'x', args: ['y'] }] }] }),
      /unsupported keys args/,
    );
    assert.throws(
      () =>
        buildPluginHooks({
          Stop: [{ hooks: [{ type: 'command', command: 'node ${CLAUDE_PROJECT_DIR}/x.js' }] }],
        }),
      /without braces/,
    );
    assert.throws(
      () => buildPluginHooks({ Stop: [{ hooks: [{ type: 'command', command: 'echo ${HOME}' }] }] }),
      /without braces/,
    );
    assert.throws(
      () =>
        buildPluginHooks({
          PreToolUse: [
            { matcher: 'Bash', hooks: [{ type: 'command', command: 'x', if: 'Bash(${X})' }] },
          ],
        }),
      /without braces/,
    );
    assert.throws(() => buildPluginHooks({ Stop: [null] }), /hooks\.Stop\[0\] must be an object/);
    assert.throws(
      () => buildPluginHooks({ Stop: [{ hooks: 'x' }] }),
      /hooks\.Stop\[0\]\.hooks must be an array/,
    );
    assert.throws(
      () => buildPluginHooks({ Stop: [{ hooks: [null] }] }),
      /hooks\.Stop\[0\]\.hooks\[0\] must be an object/,
    );
    const withIf = (rule) =>
      buildPluginHooks({
        PreToolUse: [{ matcher: 'Edit', hooks: [{ type: 'command', command: 'x', if: rule }] }],
      });
    assert.throws(() => withIf('Edit(src/**)'), /file-tool path condition/);
    for (const rule of [
      'Edit(/src/**)',
      'Edit(*.ts)',
      'Edit(**/src/**)',
      'Edit(//abs/**)',
      'Read(~/x/**)',
    ])
      assert.throws(() => withIf(rule), /file-tool path condition/, rule);
    assert.doesNotThrow(() => withIf('Bash(git push *)'));
  });
  test('hooks.json は .claude/settings.json から生成したものと一致する', () => {
    const result = spawnSync('node', [join(scripts, 'generate-hooks.mjs'), '--check'], {
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
  });
});
