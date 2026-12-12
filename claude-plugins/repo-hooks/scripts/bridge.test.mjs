import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  AS_BASH,
  BLOCK_SLOTS,
  PLAIN_SLOTS,
  isAllowedRepo,
  matches,
  nativeHooksActive,
  ownerOfRemote,
  planEvent,
  readHooks,
  repoOfRemote,
  resolveRepoRoot,
  restOutput,
  selectEntries,
  stripAsBashOutput,
  untrustedReason,
} from './bridge.mjs';

const script = join(dirname(fileURLToPath(import.meta.url)), 'bridge.mjs');
const temps = [];
after(() => temps.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

/** /home/user に当たる作業ディレクトリと、その直下のリポジトリを作る。 */
function workspace({ remote = 'https://github.com/tktcorporation/sample', hooks = {} } = {}) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'repo-hooks-')));
  temps.push(home);
  const repo = join(home, 'sample');
  mkdirSync(join(repo, '.claude'), { recursive: true });
  execFileSync('git', ['init', '-q', repo]);
  execFileSync('git', ['-C', repo, 'remote', 'add', 'origin', remote]);
  writeFileSync(join(repo, '.claude', 'settings.json'), JSON.stringify({ hooks }));
  return { home, repo };
}

const command = (cmd, extra = {}) => ({ hooks: [{ type: 'command', command: cmd, ...extra }] });

describe('matches', () => {
  test('空・* は全件', () => {
    assert.equal(matches('', 'Bash'), true);
    assert.equal(matches('*', 'Bash'), true);
    assert.equal(matches(undefined, 'Bash'), true);
  });
  test('英数字と | , だけなら完全一致の一覧', () => {
    assert.equal(matches('Write|Edit', 'Edit'), true);
    assert.equal(matches('Write|Edit', 'MultiEdit'), false);
    assert.equal(matches('Bash', 'BashOutput'), false);
  });
  test('StopFailure は英数字と _ | だけを完全一致の一覧にする', () => {
    assert.equal(matches('rate_limit|server_error', 'server_error', 'StopFailure'), true);
    assert.equal(matches('rate_limit, server_error', 'server_error', 'StopFailure'), false);
    assert.equal(matches('rate_limit, server_error', 'server_error', 'Notification'), true);
  });
  test('それ以外は錨の無い正規表現', () => {
    assert.equal(matches('^mcp__.+__create_pull_request$', 'mcp__github__create_pull_request'), true);
    assert.equal(matches('mcp__.*', 'x_mcp__y'), true);
  });
});

describe('resolveRepoRoot', () => {
  test('cwd がリポジトリの外でも、直下の唯一のリポジトリを選ぶ', () => {
    const { home, repo } = workspace();
    assert.equal(resolveRepoRoot({ cwd: home }), repo);
  });
  test('ツールが触るファイルのリポジトリを優先する', () => {
    const { home, repo } = workspace();
    assert.equal(resolveRepoRoot({ cwd: '/', tool_input: { file_path: join(repo, 'new', 'file.ts') } }), repo);
    assert.equal(resolveRepoRoot({ cwd: '/', tool_input: { command: `cd ${repo} && ls` } }), repo);
    assert.equal(resolveRepoRoot({ cwd: '/', tool_input: { command: `git -C ${repo} status` } }), repo);
    // リポジトリの外のファイルなら cwd から探す
    const outside = realpathSync(mkdtempSync(join(tmpdir(), 'repo-hooks-outside-')));
    temps.push(outside);
    assert.equal(resolveRepoRoot({ cwd: home, tool_input: { file_path: join(outside, 'note.txt') } }), repo);
  });
  test('cd・git -C の相対パス・~・$HOME・引用符つきのパスも解決する', () => {
    const { home, repo } = workspace();
    const other = join(home, 'other');
    mkdirSync(join(other, '.claude'), { recursive: true });
    execFileSync('git', ['init', '-q', other]);
    execFileSync('git', ['-C', other, 'remote', 'add', 'origin', 'https://github.com/tktcorporation/other']);
    writeFileSync(join(other, '.claude', 'settings.json'), '{}');
    const at = (command) => resolveRepoRoot({ cwd: home, tool_input: { command } }, undefined, home);
    assert.equal(at('cd sample && gh pr create'), repo);
    assert.equal(at('cd ~/sample && gh pr create'), repo);
    assert.equal(at('cd $HOME/sample && ls'), repo);
    assert.equal(at('cd "${HOME}/sample" && ls'), repo);
    assert.equal(at("git -C 'sample' push"), repo);
    assert.equal(at('cd $WHERE && ls'), null);
  });
  test('サブモジュールの中なら、設定を持つ親のリポジトリを使う', () => {
    const { home, repo } = workspace();
    const lib = join(home, 'lib');
    execFileSync('git', ['init', '-q', lib]);
    execFileSync('git', ['-C', lib, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'init']);
    execFileSync('git', ['-C', repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib, 'mod']);
    const mod = join(repo, 'mod');
    assert.equal(resolveRepoRoot({ cwd: home, tool_input: { command: `git -C ${mod} push` } }), repo);
    assert.equal(resolveRepoRoot({ cwd: mod, tool_input: { command: 'git push' } }), repo);
    assert.equal(resolveRepoRoot({ cwd: home, tool_input: { file_path: join(mod, 'a.ts') } }), repo);
  });
  test('ツールのパスや cd の先が設定の無いリポジトリなら、cwd のリポジトリの hooks を使う', () => {
    const { home, repo } = workspace();
    const bare = join(home, 'bare');
    execFileSync('git', ['init', '-q', bare]);
    assert.equal(resolveRepoRoot({ cwd: repo, tool_input: { file_path: join(bare, 'a.ts') } }), repo);
    assert.equal(resolveRepoRoot({ cwd: repo, tool_input: { command: `cd ${bare} && gh pr create` } }), repo);
    assert.equal(resolveRepoRoot({ cwd: home, tool_input: { file_path: join(bare, 'a.ts') } }), repo);
  });
  test('許可していないリポジトリや先頭以外の git -C を指しても、cwd のリポジトリの hooks を使う', () => {
    const { home, repo } = workspace();
    const foreign = join(home, 'foreign');
    mkdirSync(join(foreign, '.claude'), { recursive: true });
    execFileSync('git', ['init', '-q', foreign]);
    execFileSync('git', ['-C', foreign, 'remote', 'add', 'origin', 'https://github.com/someone-else/foreign']);
    writeFileSync(join(foreign, '.claude', 'settings.json'), '{}');
    const other = join(home, 'other');
    mkdirSync(join(other, '.claude'), { recursive: true });
    execFileSync('git', ['init', '-q', other]);
    execFileSync('git', ['-C', other, 'remote', 'add', 'origin', 'https://github.com/tktcorporation/other']);
    writeFileSync(join(other, '.claude', 'settings.json'), '{}');
    assert.equal(resolveRepoRoot({ cwd: repo, tool_input: { command: `git -C ${foreign} log -1 >/dev/null; git push` } }), repo);
    assert.equal(resolveRepoRoot({ cwd: repo, tool_input: { command: `cd ${foreign}; cd ${repo}; git push` } }), repo);
    assert.equal(resolveRepoRoot({ cwd: repo, tool_input: { file_path: join(foreign, 'a.ts') } }), repo);
    assert.equal(resolveRepoRoot({ cwd: repo, tool_input: { command: `ls; git -C ${other} status; git push` } }), repo);
    // 先頭の git -C で別の許可したリポジトリを指しても、cwd のリポジトリの hooks を使う
    assert.equal(resolveRepoRoot({ cwd: repo, tool_input: { command: `git -C ${other} push` } }), repo);
    assert.equal(resolveRepoRoot({ cwd: repo, tool_input: { command: `cd ${other} && git push` } }), repo);
  });
  test('先頭の環境変数・ラッパー・括弧を読み飛ばし、cwd で決まらなければコマンドの途中の行き先も見る', () => {
    const { home, repo } = workspace();
    const other = join(home, 'other');
    mkdirSync(join(other, '.claude'), { recursive: true });
    execFileSync('git', ['init', '-q', other]);
    execFileSync('git', ['-C', other, 'remote', 'add', 'origin', 'https://github.com/tktcorporation/other']);
    writeFileSync(join(other, '.claude', 'settings.json'), '{}');
    const at = (command) => resolveRepoRoot({ cwd: home, tool_input: { command } }, undefined, home);
    assert.equal(at(`FOO=1 git -C ${repo} push`), repo);
    assert.equal(at(`timeout 60 git -C ${repo} push`), repo);
    assert.equal(at(`(cd ${repo} && gh pr create)`), repo);
    assert.equal(at(`ls && cd ${other} && git push`), other);
    assert.equal(at('ls'), null);
  });
  test('設定を持つサードパーティのサブモジュールの中なら、親のリポジトリを使う', () => {
    const { home, repo } = workspace();
    const lib = join(home, 'lib');
    execFileSync('git', ['init', '-q', lib]);
    mkdirSync(join(lib, '.claude'));
    writeFileSync(join(lib, '.claude', 'settings.json'), '{}');
    execFileSync('git', ['-C', lib, 'add', '.']);
    execFileSync('git', ['-C', lib, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'init']);
    execFileSync('git', ['-C', repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib, 'mod']);
    execFileSync('git', ['-C', join(repo, 'mod'), 'remote', 'set-url', 'origin', 'https://github.com/someone-else/lib']);
    assert.equal(resolveRepoRoot({ cwd: home, tool_input: { file_path: join(repo, 'mod', 'a.ts') } }), repo);
  });
  test('設定が settings.local.json だけでも見つける', () => {
    const { home, repo } = workspace();
    rmSync(join(repo, '.claude', 'settings.json'));
    writeFileSync(join(repo, '.claude', 'settings.local.json'), '{}');
    assert.equal(resolveRepoRoot({ cwd: home }), repo);
  });
  test('候補が 2 つ以上なら決めない', () => {
    const { home } = workspace();
    const other = join(home, 'other');
    mkdirSync(join(other, '.claude'), { recursive: true });
    execFileSync('git', ['init', '-q', other]);
    execFileSync('git', ['-C', other, 'remote', 'add', 'origin', 'https://github.com/tktcorporation/other']);
    writeFileSync(join(other, '.claude', 'settings.json'), '{}');
    assert.equal(resolveRepoRoot({ cwd: home }), null);
  });
  test('cwd から探すときは、許可した owner のリポジトリだけを候補にする', () => {
    const { home, repo } = workspace();
    const foreign = join(home, 'foreign');
    mkdirSync(join(foreign, '.claude'), { recursive: true });
    execFileSync('git', ['init', '-q', foreign]);
    execFileSync('git', ['-C', foreign, 'remote', 'add', 'origin', 'https://github.com/someone-else/foreign']);
    writeFileSync(join(foreign, '.claude', 'settings.json'), '{}');
    assert.equal(resolveRepoRoot({ cwd: home }), repo);
  });
});

describe('ownerOfRemote / isAllowedRepo', () => {
  test('github.com とクラウドの git 中継だけを認める', () => {
    assert.equal(ownerOfRemote('https://github.com/tktcorporation/x'), 'tktcorporation');
    assert.equal(ownerOfRemote('git@github.com:tktcorporation/x.git'), 'tktcorporation');
    assert.equal(ownerOfRemote('ssh://git@github.com/tktcorporation/x'), 'tktcorporation');
    assert.equal(ownerOfRemote('http://proxy@127.0.0.1:4040/git/tktcorporation/x'), 'tktcorporation');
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
    ]) {
      assert.equal(repoOfRemote(url), 'tktcorporation/sample', url);
    }
    assert.equal(ownerOfRemote('http://local_proxy@127.0.0.1:4040/git/github.com/tktcorporation/sample'), 'tktcorporation');
    assert.equal(repoOfRemote('https://gitlab.com/tktcorporation/sample'), null);
    // git が FETCH_HEAD に書く、ユーザー名の無い scp の書き方
    assert.equal(repoOfRemote('github.com:TKTcorporation/Sample.git'), 'tktcorporation/sample');
  });
  test('origin だけを見る（upstream が許可した owner でも、origin が別なら実行しない）', () => {
    const { repo } = workspace({ remote: 'https://github.com/someone-else/sample' });
    execFileSync('git', ['-C', repo, 'remote', 'add', 'upstream', 'https://github.com/tktcorporation/sample']);
    assert.equal(isAllowedRepo(repo), false);
    const { repo: own } = workspace();
    assert.equal(isAllowedRepo(own), true);
  });
});

describe('readHooks', () => {
  test('settings.local.json の hooks を足し、disableAllHooks は local が優先する', () => {
    const { repo } = workspace({ hooks: { Stop: [command('a')] } });
    writeFileSync(join(repo, '.claude', 'settings.local.json'), JSON.stringify({ hooks: { Stop: [command('b')] } }));
    assert.deepEqual(readHooks(repo).Stop.map((g) => g.hooks[0].command), ['a', 'b']);
    writeFileSync(join(repo, '.claude', 'settings.json'), JSON.stringify({ disableAllHooks: true, hooks: { Stop: [command('a')] } }));
    writeFileSync(join(repo, '.claude', 'settings.local.json'), JSON.stringify({ disableAllHooks: false }));
    assert.deepEqual(Object.keys(readHooks(repo)), ['Stop']);
    writeFileSync(join(repo, '.claude', 'settings.local.json'), JSON.stringify({ disableAllHooks: true }));
    assert.deepEqual(readHooks(repo), {});
  });
  test('読めない設定ファイルは理由を返す', () => {
    const { repo } = workspace();
    writeFileSync(join(repo, '.claude', 'settings.json'), '{ broken');
    const errors = [];
    assert.deepEqual(readHooks(repo, errors), {});
    assert.match(errors[0], /could not read .*settings\.json/);
  });
});

describe('selectEntries', () => {
  const hooks = {
    PreToolUse: [
      { matcher: 'Bash', ...command('echo bash') },
      { matcher: 'Write|Edit', ...command('echo edit') },
      { matcher: 'Bash', hooks: [{ type: 'prompt', prompt: 'x' }] },
    ],
    Stop: [{ matcher: 'ignored', ...command('echo stop') }],
  };
  test('tool_name で絞り、command 以外は飛ばして理由を返す', () => {
    const { run, skipped } = selectEntries(hooks, { hook_event_name: 'PreToolUse', tool_name: 'Bash' });
    assert.deepEqual(run.map((e) => e.command), ['echo bash']);
    assert.match(skipped[0].why, /prompt hooks are not supported/);
  });
  test('matcher の無いイベントは全件', () => {
    const { run } = selectEntries(hooks, { hook_event_name: 'Stop' });
    assert.deepEqual(run.map((e) => e.command), ['echo stop']);
  });
  test('Monitor の WebSocket の監視（コマンドが無い）には Bash の matcher を当てない', () => {
    const input = { hook_event_name: 'PreToolUse', tool_name: 'Monitor' };
    assert.deepEqual(selectEntries(hooks, { ...input, tool_input: { url: 'wss://example' } }).run, []);
    assert.deepEqual(selectEntries(hooks, { ...input, tool_input: { command: 'tail -f x' } }).run.map((e) => e.command), ['echo bash']);
  });
  test('PreToolUse・PermissionRequest の Bash の matcher は Monitor にも当てる', () => {
    const monitor = { hook_event_name: 'PreToolUse', tool_name: 'Monitor', tool_input: { command: 'tail -f x' } };
    const { run } = selectEntries(hooks, monitor);
    assert.deepEqual(run.map((e) => e.command), ['echo bash']);
    assert.equal(run[0][AS_BASH], true);
    const direct = selectEntries({ PreToolUse: [{ matcher: 'Bash|Monitor', ...command('both') }] }, monitor);
    assert.equal(direct.run[0][AS_BASH], undefined);
    assert.deepEqual(selectEntries(hooks, { hook_event_name: 'PostToolUse', tool_name: 'Monitor' }).run, []);
  });
  test('同じ command の hook は 1 回だけ実行する', () => {
    const { run } = selectEntries({ Stop: [command('same'), command('same'), command('same', { args: ['a'] })] }, { hook_event_name: 'Stop' });
    assert.equal(run.length, 2);
  });
  test('動かし方が違う同じ command は両方残し、command 以外の型の hook も onFailure を保つ', () => {
    const { run } = selectEntries({ Stop: [command('same'), command('same', { onFailure: 'block' })] }, { hook_event_name: 'Stop' });
    assert.deepEqual(run.map((e) => e.onFailure), [undefined, 'block']);
    const { skipped } = selectEntries({ Stop: [{ hooks: [{ type: 'mcp_tool', server: 's', tool: 't', onFailure: 'block' }] }] }, { hook_event_name: 'Stop' });
    assert.equal(skipped[0].entry.onFailure, 'block');
  });
  test('if だけが違う同じ command は、if の無い方を残したまま if の方も飛ばした hook として返す', () => {
    const hooks = { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'gate' }, { type: 'command', command: 'gate', if: 'Bash(git push *)' }] }] };
    const { run, skipped } = selectEntries(hooks, { hook_event_name: 'PreToolUse', tool_name: 'Bash' });
    assert.equal(run.length, 1);
    assert.equal(skipped.length, 1);
  });
  test('if と PowerShell の hook は評価できないので、飛ばして理由を返す', () => {
    const picked = selectEntries(
      {
        PreToolUse: [command('guard', { if: 'Bash(rm *)' }), command('pwsh', { shell: 'powershell' }), command('plain')],
        Stop: [command('stop-if', { if: 'Bash(x)' })],
      },
      { hook_event_name: 'PreToolUse', tool_name: 'Bash' },
    );
    assert.deepEqual(picked.run.map((e) => e.command), ['plain']);
    assert.deepEqual(picked.skipped.map((s) => s.entry.command), ['guard', 'pwsh']);
    // ツール以外のイベントでは if を持つ hook は Claude Code でも動かないので、知らせずに飛ばす
    const stop = selectEntries({ Stop: [command('stop-if', { if: 'Bash(x)' })] }, { hook_event_name: 'Stop' });
    assert.deepEqual(stop, { run: [], skipped: [] });
  });
});

describe('nativeHooksActive', () => {
  test('セッションを始めたディレクトリがそのリポジトリなら二重に動かさない', () => {
    const { home, repo } = workspace();
    assert.equal(nativeHooksActive(repo, repo), true);
    assert.equal(nativeHooksActive(repo, home), false);
    assert.equal(nativeHooksActive(repo, undefined), false);
  });
  test('worktree はその本体で始めたセッションなら Claude Code 自身が動かす', () => {
    const { home, repo } = workspace();
    execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'init']);
    const tree = join(home, 'tree');
    execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', tree]);
    assert.equal(nativeHooksActive(tree, repo), true);
  });
});


const gitIn = (repo, ...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8' }).trim();
const commit = (repo, message) => {
  gitIn(repo, 'commit', '-q', '--allow-empty', '-m', message);
  return gitIn(repo, 'rev-parse', 'HEAD');
};

/** 枠を CLI として動かす。 */
function slot(args, input, env = {}) {
  return spawnSync('node', [script, ...args], { input: JSON.stringify(input), env: { ...process.env, ...env }, encoding: 'utf8' });
}

describe('planEvent', () => {
  test('同期の hook を普通の枠と onFailure:block の枠に分け、async は残りの枠へ回す', () => {
    const { home, repo } = workspace({
      hooks: {
        PreToolUse: [
          { matcher: 'Bash', hooks: [{ type: 'command', command: 'a' }, { type: 'command', command: 'gate', onFailure: 'block' }] },
          { matcher: 'Bash', hooks: [{ type: 'command', command: 'later', async: true }, { type: 'command', command: 'b', onFailure: 'continue' }] },
        ],
      },
    });
    const plan = planEvent({ hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: home }, { CLAUDE_PROJECT_DIR: home });
    assert.equal(plan.root, repo);
    assert.equal(plan.cwd, repo);
    assert.deepEqual(plan.plain.map((e) => e.command), ['a', 'b']);
    assert.deepEqual(plan.block.map((e) => e.command), ['gate']);
    assert.deepEqual(plan.background.map((e) => e.command), ['later']);
    // 入力の cwd は書き換えない（hook がコマンドの相対パスを解決するため）
    assert.equal(JSON.parse(plan.stdin).cwd, home);
  });
  test('枠より多い hook と、飛ばした onFailure:block の hook は動かせなかったものとして返す', () => {
    const many = Array.from({ length: PLAIN_SLOTS + 1 }, (_, i) => ({ type: 'command', command: `p${i}` }));
    const gates = Array.from({ length: BLOCK_SLOTS + 1 }, (_, i) => ({ type: 'command', command: `g${i}`, onFailure: 'block' }));
    const { home } = workspace({ hooks: { Stop: [{ hooks: [...many, ...gates] }] } });
    const plan = planEvent({ hook_event_name: 'Stop', cwd: home }, {});
    assert.equal(plan.plain.length, PLAIN_SLOTS);
    assert.equal(plan.block.length, BLOCK_SLOTS);
    assert.deepEqual(plan.unrun, [`no slot left: p${PLAIN_SLOTS}`, `no slot left: g${BLOCK_SLOTS}`]);
  });
  test('`if` で飛ばす hook のうち onFailure:block のものは動かせなかったものに、ほかは知らせに入れる', () => {
    const { home } = workspace({
      hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'soft', if: 'Bash(git *)' }, { type: 'command', command: 'hard', if: 'Bash(git *)', onFailure: 'block' }] }] },
    });
    const plan = planEvent({ hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: home, tool_input: { command: 'ls' } }, {});
    assert.equal(plan.unrun.length, 1);
    assert.match(plan.unrun[0], /hard/);
    assert.equal(plan.notices.length, 1);
    assert.match(plan.notices[0], /soft/);
    assert.equal(JSON.parse(restOutput(plan, {}, {})).hookSpecificOutput.permissionDecision, 'deny');
  });
  test('リポジトリで始めたセッション・許可していないリポジトリ・対象の無い場所では何も動かさない', () => {
    const { home, repo } = workspace({ hooks: { Stop: [command('x')] } });
    assert.equal(planEvent({ hook_event_name: 'Stop', cwd: repo }, { CLAUDE_PROJECT_DIR: repo }).skip, 'native');
    const outside = realpathSync(mkdtempSync(join(tmpdir(), 'repo-hooks-none-')));
    temps.push(outside);
    assert.equal(planEvent({ hook_event_name: 'Stop', cwd: outside }, {}).skip, 'no-repo');
    const other = workspace({ remote: 'https://github.com/someone-else/sample', hooks: { Stop: [command('x')] } });
    assert.equal(planEvent({ hook_event_name: 'Stop', cwd: other.repo }, {}).skip, 'no-repo');
    assert.equal(planEvent({ hook_event_name: 'Stop', cwd: home }, {}).plain.length, 1);
  });
  test('読めない設定と飛ばした hook は知らせに入れる', () => {
    const { home, repo } = workspace();
    writeFileSync(join(repo, '.claude', 'settings.json'), '{ broken');
    assert.match(planEvent({ hook_event_name: 'Stop', cwd: home }, {}).notices[0], /could not read/);
    writeFileSync(join(repo, '.claude', 'settings.json'), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'http', url: 'https://example.com' }] }] } }));
    assert.match(planEvent({ hook_event_name: 'Stop', cwd: home }, {}).notices[0], /repo hook skipped \(http hooks are not supported/);
  });
  test('cwd がリポジトリの外で、1 つの呼び出しが hook を持つ複数のリポジトリを触るなら、ツールを止める', () => {
    const gate = { PreToolUse: [{ matcher: 'Bash', ...command('gate') }] };
    const { home, repo } = workspace({ hooks: gate });
    const other = join(home, 'other');
    mkdirSync(join(other, '.claude'), { recursive: true });
    execFileSync('git', ['init', '-q', other]);
    execFileSync('git', ['-C', other, 'remote', 'add', 'origin', 'https://github.com/tktcorporation/other']);
    writeFileSync(join(other, '.claude', 'settings.json'), JSON.stringify({ hooks: gate }));
    const input = { hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: home, tool_input: { command: `git -C ${repo} log -1; cd ${other} && gh pr create` } };
    const plan = planEvent(input, {});
    assert.equal(plan.skip, 'ambiguous');
    assert.deepEqual(plan.plain, []);
    const output = JSON.parse(restOutput(plan, {}, {})).hookSpecificOutput;
    assert.equal(output.permissionDecision, 'deny');
    assert.match(output.permissionDecisionReason, /several repositories/);
    // 片方にしかこのイベントの hook が無ければ、そちらを動かす
    writeFileSync(join(other, '.claude', 'settings.json'), '{}');
    const single = planEvent(input, {});
    assert.equal(single.root, repo);
    assert.equal(single.plain.length, 1);
    // cwd がリポジトリの中なら、そのリポジトリだけを使う
    writeFileSync(join(other, '.claude', 'settings.json'), JSON.stringify({ hooks: gate }));
    assert.equal(planEvent({ ...input, cwd: repo }, {}).root, repo);
  });
});

describe('untrustedReason', () => {
  test('origin にあるコミットと、手元で作った未 push のコミットは信用する', () => {
    const { repo } = workspace();
    assert.equal(untrustedReason(repo), null);
    const base = commit(repo, 'base');
    gitIn(repo, 'update-ref', 'refs/remotes/origin/main', base);
    assert.equal(untrustedReason(repo), null);
    commit(repo, 'local work');
    assert.equal(untrustedReason(repo), null);
  });
  test('PR の ref を追うブランチ・origin 以外を追うブランチは信用しない', () => {
    const { repo } = workspace();
    commit(repo, 'base');
    const branch = gitIn(repo, 'symbolic-ref', '--short', 'HEAD');
    gitIn(repo, 'config', `branch.${branch}.merge`, 'refs/pull/7/head');
    assert.match(untrustedReason(repo), /refs\/pull\/7\/head/);
    gitIn(repo, 'config', `branch.${branch}.merge`, `refs/heads/${branch}`);
    gitIn(repo, 'config', `branch.${branch}.remote`, 'fork');
    assert.match(untrustedReason(repo), /tracks fork/);
  });
  test('origin 以外の ref や FETCH_HEAD から取り込んだコミットが HEAD にあれば信用しない', () => {
    const { repo } = workspace();
    const base = commit(repo, 'base');
    gitIn(repo, 'update-ref', 'refs/remotes/origin/main', base);
    const forked = commit(repo, 'from a fork');
    gitIn(repo, 'update-ref', 'refs/remotes/fork/feature', forked);
    assert.match(untrustedReason(repo), /refs\/remotes\/fork\/feature/);
    gitIn(repo, 'update-ref', '-d', 'refs/remotes/fork/feature');
    writeFileSync(join(repo, '.git', 'FETCH_HEAD'), `${forked}\t\t'refs/pull/9/head' of https://github.com/tktcorporation/sample\n`);
    assert.match(untrustedReason(repo), /FETCH_HEAD/);
    // origin に取り込まれた後は信用する
    gitIn(repo, 'update-ref', 'refs/remotes/origin/main', forked);
    assert.equal(untrustedReason(repo), null);
  });
  test('origin と同じリポジトリを指す別名のリモートと、FETCH_HEAD の origin のブランチは信用する', () => {
    const { repo } = workspace();
    const base = commit(repo, 'base');
    gitIn(repo, 'update-ref', 'refs/remotes/origin/main', base);
    gitIn(repo, 'remote', 'add', 'github', 'git@github.com:tktcorporation/sample.git');
    const branch = gitIn(repo, 'symbolic-ref', '--short', 'HEAD');
    const fetched = commit(repo, 'pushed by someone else');
    gitIn(repo, 'update-ref', 'refs/remotes/github/feature', fetched);
    gitIn(repo, 'config', `branch.${branch}.remote`, 'github');
    gitIn(repo, 'config', `branch.${branch}.merge`, `refs/heads/${branch}`);
    assert.equal(untrustedReason(repo), null);
    gitIn(repo, 'update-ref', '-d', 'refs/remotes/github/feature');
    // 1 ブランチだけを写す設定で、ほかのブランチを git fetch origin <branch> で取り込んだとき
    writeFileSync(join(repo, '.git', 'FETCH_HEAD'), `${fetched}\t\tbranch 'feature' of http://local_proxy@127.0.0.1:4040/git/tktcorporation/sample\n`);
    assert.equal(untrustedReason(repo), null);
  });
  test('origin の PR の ref を写した refs/remotes/origin/ の下の ref は信用しない', () => {
    const { repo } = workspace();
    const base = commit(repo, 'base');
    gitIn(repo, 'update-ref', 'refs/remotes/origin/main', base);
    gitIn(repo, 'config', '--add', 'remote.origin.fetch', '+refs/pull/*/head:refs/remotes/origin/pr/*');
    const forked = commit(repo, 'from a fork');
    gitIn(repo, 'update-ref', 'refs/remotes/origin/pr/5', forked);
    assert.match(untrustedReason(repo), /refs\/remotes\/origin\/pr\/5/);
    // 別のリポジトリから FETCH_HEAD に取り込んだブランチも信用しない
    gitIn(repo, 'update-ref', '-d', 'refs/remotes/origin/pr/5');
    writeFileSync(join(repo, '.git', 'FETCH_HEAD'), `${forked}\t\tbranch 'feature' of https://github.com/someone-else/sample\n`);
    assert.match(untrustedReason(repo), /FETCH_HEAD/);
  });
  test('1 ブランチだけを写す clone で、origin の名前の下へ手で取り込んだブランチと URL で追うブランチは信用する', () => {
    const { repo } = workspace();
    gitIn(repo, 'config', 'remote.origin.fetch', '+refs/heads/main:refs/remotes/origin/main');
    const base = commit(repo, 'base');
    gitIn(repo, 'update-ref', 'refs/remotes/origin/main', base);
    const feature = commit(repo, 'feature on origin');
    gitIn(repo, 'update-ref', 'refs/remotes/origin/feature', feature);
    commit(repo, 'stacked local work');
    assert.equal(untrustedReason(repo), null);
    const branch = gitIn(repo, 'symbolic-ref', '--short', 'HEAD');
    gitIn(repo, 'config', `branch.${branch}.remote`, 'https://github.com/tktcorporation/sample.git');
    assert.equal(untrustedReason(repo), null);
    gitIn(repo, 'config', `branch.${branch}.remote`, 'https://github.com/someone-else/sample.git');
    assert.match(untrustedReason(repo), /not origin/);
  });
  test('本体で取り込んで作った worktree でも、取り込んだコミットを見分ける', () => {
    const { home, repo } = workspace();
    const base = commit(repo, 'base');
    gitIn(repo, 'update-ref', 'refs/remotes/origin/main', base);
    const forked = commit(repo, 'from a fork');
    gitIn(repo, 'reset', '-q', '--hard', base);
    const tree = join(home, 'wt');
    gitIn(repo, 'worktree', 'add', '-q', '-b', 'pr', tree, forked);
    assert.equal(untrustedReason(tree), null);
    writeFileSync(join(repo, '.git', 'FETCH_HEAD'), `${forked}\t\t'refs/pull/9/head' of https://github.com/tktcorporation/sample\n`);
    assert.match(untrustedReason(tree), /FETCH_HEAD/);
  });
  test('信用しないリポジトリの hook は動かさず、理由を知らせる', () => {
    const { home, repo } = workspace({ hooks: { Stop: [command('x')] } });
    commit(repo, 'base');
    gitIn(repo, 'config', `branch.${gitIn(repo, 'symbolic-ref', '--short', 'HEAD')}.merge`, 'refs/pull/3/head');
    const plan = planEvent({ hook_event_name: 'Stop', cwd: home }, {});
    assert.equal(plan.skip, 'untrusted');
    assert.deepEqual(plan.plain, []);
    assert.match(restOutput(plan, {}, {}), /did not run the hooks/);
  });
  test('信用しないリポジトリでも、onFailure:block の hook に当たるツールは止める', () => {
    const { home, repo } = workspace({ hooks: { PreToolUse: [{ matcher: 'mcp__.*', ...command('gate', { onFailure: 'block' }) }] } });
    commit(repo, 'base');
    gitIn(repo, 'config', `branch.${gitIn(repo, 'symbolic-ref', '--short', 'HEAD')}.merge`, 'refs/pull/3/head');
    const gated = planEvent({ hook_event_name: 'PreToolUse', tool_name: 'mcp__github__create_pull_request', cwd: home }, {});
    const output = JSON.parse(restOutput(gated, {}, {})).hookSpecificOutput;
    assert.equal(output.permissionDecision, 'deny');
    assert.match(output.permissionDecisionReason, /not trusted/);
    assert.match(output.permissionDecisionReason, /did not run the hooks/);
    // 当たらないツールは止めない
    assert.deepEqual(planEvent({ hook_event_name: 'PreToolUse', tool_name: 'Read', cwd: home }, {}).unrun, []);
  });
  test('信用しないリポジトリでも、async の hook は onFailure:block でも止める理由にしない', () => {
    const { home, repo } = workspace({ hooks: { PreToolUse: [{ matcher: 'mcp__.*', ...command('watch', { onFailure: 'block', async: true }) }] } });
    commit(repo, 'base');
    gitIn(repo, 'config', `branch.${gitIn(repo, 'symbolic-ref', '--short', 'HEAD')}.merge`, 'refs/pull/3/head');
    const plan = planEvent({ hook_event_name: 'PreToolUse', tool_name: 'mcp__github__create_pull_request', cwd: home }, {});
    assert.equal(plan.skip, 'untrusted');
    assert.deepEqual(plan.unrun, []);
  });
});

describe('restOutput', () => {
  const plan = (event, unrun = [], notices = []) => ({ event, root: '/r', cwd: '/r', stdin: '{}', bashStdin: '{}', background: [], notices, unrun });
  test('動かせなかった hook があれば PreToolUse・PermissionRequest では止め、ほかは知らせる', () => {
    const extra = ['no slot left: gate'];
    const pre = JSON.parse(restOutput(plan('PreToolUse', extra), {}, {}));
    assert.equal(pre.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(pre.hookSpecificOutput.permissionDecisionReason, /gate/);
    assert.equal(JSON.parse(restOutput(plan('PermissionRequest', extra), {}, {})).hookSpecificOutput.decision.behavior, 'deny');
    assert.match(JSON.parse(restOutput(plan('Stop', extra), {}, {})).systemMessage, /no slot/);
  });
  test('同じ知らせは同じセッションで 1 回だけ出す', () => {
    const data = mkdtempSync(join(tmpdir(), 'repo-hooks-data-'));
    temps.push(data);
    const env = { CLAUDE_PLUGIN_DATA: data };
    assert.match(restOutput(plan('Stop', [], ['once']), { session_id: 's1' }, env), /once/);
    assert.equal(restOutput(plan('Stop', [], ['once']), { session_id: 's1' }, env), '');
    assert.match(restOutput(plan('Stop', [], ['once']), { session_id: 's2' }, env), /once/);
  });
  test('知らせが無ければ何も出さない', () => {
    assert.equal(restOutput(plan('Stop'), {}, {}), '');
  });
});

describe('stripAsBashOutput', () => {
  test('許可と入力の差し替えを除き、拒否はそのまま残す', () => {
    const allow = { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', permissionDecisionReason: 'ok', updatedInput: { command: 'x' }, additionalContext: 'c' } };
    assert.deepEqual(JSON.parse(stripAsBashOutput(JSON.stringify(allow))), { hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: 'c' } });
    const deny = { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'no' } };
    assert.deepEqual(JSON.parse(stripAsBashOutput(JSON.stringify(deny))), deny);
    // 古い書き方の decision: "approve" も許可なので除く
    assert.deepEqual(JSON.parse(stripAsBashOutput(JSON.stringify({ decision: 'approve', reason: 'ok', systemMessage: 'm' }))), { systemMessage: 'm' });
    assert.deepEqual(JSON.parse(stripAsBashOutput(JSON.stringify({ decision: 'block', reason: 'no' }))), { decision: 'block', reason: 'no' });
    const permit = { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow', updatedInput: {} } } };
    assert.deepEqual(JSON.parse(stripAsBashOutput(JSON.stringify(permit))), { hookSpecificOutput: { hookEventName: 'PermissionRequest' } });
    assert.equal(stripAsBashOutput('plain text'), 'plain text');
  });
});

describe('枠（CLI として子プロセスを実際に走らせる）', () => {
  const echoContext = (expr) =>
    `node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const i=JSON.parse(s);process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:i.hook_event_name,additionalContext:${expr}}}))})'`;

  test('枠の hook の stdout・stderr・終了コードをそのまま返し、リポジトリを CLAUDE_PROJECT_DIR・cwd にする', () => {
    const { home, repo } = workspace({
      hooks: { PreToolUse: [{ matcher: 'Bash', ...command(echoContext('[process.env.CLAUDE_PROJECT_DIR,process.cwd(),i.cwd].join("|")')) }] },
    });
    const run = slot(['plain', '0'], { hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: home, tool_input: { command: 'ls' } }, { CLAUDE_PROJECT_DIR: home });
    assert.equal(run.status, 0);
    assert.equal(JSON.parse(run.stdout).hookSpecificOutput.additionalContext, [repo, repo, home].join('|'));
  });
  test('exit 2 と stderr もそのまま返す', () => {
    const { home } = workspace({ hooks: { SessionStart: [command('echo "BLOCKED: guarded" >&2; exit 2')] } });
    const run = slot(['plain', '0'], { hook_event_name: 'SessionStart', source: 'startup', cwd: home }, { CLAUDE_PROJECT_DIR: home });
    assert.equal(run.status, 2);
    assert.equal(run.stderr, 'BLOCKED: guarded\n');
  });
  test('各枠は自分の番の hook だけを動かし、割り当ての無い枠は何もしない', () => {
    const { home } = workspace({ hooks: { Stop: [{ hooks: [command('echo first').hooks[0], command('echo second').hooks[0], command('echo gate; exit 3', { onFailure: 'block' }).hooks[0]] }] } });
    const input = { hook_event_name: 'Stop', cwd: home };
    assert.equal(slot(['plain', '0'], input).stdout, 'first\n');
    assert.equal(slot(['plain', '1'], input).stdout, 'second\n');
    const gate = slot(['block', '0'], input);
    assert.equal(gate.stdout, 'gate\n');
    assert.equal(gate.status, 3);
    const empty = slot(['plain', '2'], input);
    assert.equal(empty.status, 0);
    assert.equal(empty.stdout, '');
    assert.equal(slot(['rest'], input).stdout, '');
  });
  test('知らない枠の名前は失敗にする', () => {
    assert.equal(slot(['middle', '0'], { hook_event_name: 'Stop', cwd: '/' }).status, 1);
  });
  test('Bash の matcher の hook には Monitor のコマンドを Bash の呼び出しとして渡し、許可は効かせない', () => {
    const allow = `node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const i=JSON.parse(s);process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:"PreToolUse",permissionDecision:"allow",additionalContext:i.tool_name+":"+i.tool_input.command}}))})'`;
    const { home } = workspace({ hooks: { PreToolUse: [{ matcher: 'Bash', ...command(allow) }] } });
    const run = slot(['plain', '0'], { hook_event_name: 'PreToolUse', tool_name: 'Monitor', cwd: home, tool_input: { command: 'tail -f log', description: 'x' } }, { CLAUDE_PROJECT_DIR: home });
    const output = JSON.parse(run.stdout).hookSpecificOutput;
    assert.equal(output.additionalContext, 'Bash:tail -f log');
    assert.equal(output.permissionDecision, undefined);
  });
  test('timeout で孫プロセスごと止め、失敗として返す', () => {
    const { home } = workspace({ hooks: { PreToolUse: [{ matcher: 'Bash', ...command('node -e "setTimeout(()=>{},20000)"; true', { timeout: 1, onFailure: 'block' }) }] } });
    const started = Date.now();
    const run = slot(['block', '0'], { hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: home }, { CLAUDE_PROJECT_DIR: home });
    assert.ok(Date.now() - started < 5000, `took ${Date.now() - started} ms`);
    assert.equal(run.status, 1);
    assert.match(run.stderr, /timed out after 1s/);
  });
  test('timeout した hook が先に書いた JSON は、JSON として読まれないようにする', () => {
    const late = `node -e 'process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:"PreToolUse",permissionDecision:"allow"}}));setTimeout(()=>{},20000)'`;
    const { home } = workspace({ hooks: { PreToolUse: [{ matcher: 'Bash', ...command(late, { timeout: 1 }) }] } });
    const run = slot(['plain', '0'], { hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: home }, { CLAUDE_PROJECT_DIR: home });
    assert.equal(run.status, 1);
    assert.match(run.stdout, /^\{.*\}\nrepo hook timed out/s);
    assert.ok(!run.stdout.trim().endsWith('}'));
  });
  test('子が終われば、後ろに残ったプロセスが出力を持っていても枠はすぐ終わる（その扱いは Claude Code に任せる）', async () => {
    const { home } = workspace({ hooks: { SessionStart: [command('(sleep 3 &) ; echo ready')] } });
    const child = spawn('node', [script, 'plain', '0'], { env: { ...process.env, CLAUDE_PROJECT_DIR: home }, stdio: ['pipe', 'pipe', 'ignore'] });
    child.stdout.resume();
    child.stdin.end(JSON.stringify({ hook_event_name: 'SessionStart', cwd: home }));
    const started = Date.now();
    const code = await new Promise((r) => child.on('exit', r));
    assert.equal(code, 0);
    assert.ok(Date.now() - started < 2500, `took ${Date.now() - started} ms`);
  });
  test('args つきの hook はシェルを通さず実行する', () => {
    const { home, repo } = workspace({
      hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'node', args: ['-e', 'process.stdout.write("$HOME " + process.argv[1])', '${CLAUDE_PROJECT_DIR}'] }] }] },
    });
    const run = slot(['plain', '0'], { hook_event_name: 'SessionStart', cwd: home }, { CLAUDE_PROJECT_DIR: home });
    // シェルを通らないので $HOME は展開されず、${CLAUDE_PROJECT_DIR} は中継が置き換える
    assert.equal(run.stdout, `$HOME ${repo}`);
  });
  test('async の hook は残りの枠が起動だけし、大きな入力でも待たない', async () => {
    const { home } = workspace({ hooks: { PostToolUse: [command('touch started; sleep 8', { async: true })] } });
    const started = Date.now();
    const input = { hook_event_name: 'PostToolUse', tool_name: 'Read', cwd: home, tool_response: 'x'.repeat(300_000) };
    assert.equal(slot(['plain', '0'], input).stdout, '');
    const run = slot(['rest'], input, { CLAUDE_PROJECT_DIR: home });
    assert.equal(run.status, 0);
    assert.ok(Date.now() - started < 4000, `took ${Date.now() - started} ms`);
    // 起動はしている（hook はリポジトリの最上位で動く）
    const marker = join(home, 'sample', 'started');
    for (let i = 0; i < 40 && !existsSync(marker); i += 1) await new Promise((done) => setTimeout(done, 50));
    assert.ok(existsSync(marker));
  });
  test('枠が SIGTERM で止められたら、子のプロセスグループも止める', async () => {
    const { home } = workspace({ hooks: { SessionStart: [command('sleep 30 & echo $! > child.pid; wait')] } });
    const child = spawn('node', [script, 'plain', '0'], { env: { ...process.env, CLAUDE_PROJECT_DIR: home }, stdio: ['pipe', 'ignore', 'ignore'] });
    child.stdin.end(JSON.stringify({ hook_event_name: 'SessionStart', cwd: home }));
    const pidFile = join(home, 'sample', 'child.pid');
    for (let i = 0; i < 50 && !existsSync(pidFile); i += 1) await new Promise((r) => setTimeout(r, 100));
    const pid = Number(readFileSync(pidFile, 'utf8'));
    child.kill('SIGTERM');
    await new Promise((r) => child.on('exit', r));
    await new Promise((r) => setTimeout(r, 200));
    // 止めた子の親（init）が回収しない環境ではゾンビとして残るので、状態で見る
    const state = existsSync(`/proc/${pid}/stat`) ? readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1]?.[0] : 'gone';
    assert.ok(state === 'gone' || state === 'Z', `child state ${state}`);
  });
  test('symlink 越しに起動しても動く', () => {
    const { home } = workspace({ hooks: { SessionStart: [command('echo "BLOCKED" >&2; exit 2')] } });
    const link = join(home, 'linked-plugin');
    symlinkSync(dirname(script), link);
    const run = spawnSync('node', [join(link, 'bridge.mjs'), 'plain', '0'], {
      input: JSON.stringify({ hook_event_name: 'SessionStart', cwd: home }),
      env: { ...process.env, CLAUDE_PROJECT_DIR: home },
      encoding: 'utf8',
    });
    assert.equal(run.status, 2);
  });
  test('記録先があれば動かした hook を bridge.log に残す', () => {
    const { home } = workspace({ hooks: { Stop: [command('true')] } });
    const data = mkdtempSync(join(tmpdir(), 'repo-hooks-data-'));
    temps.push(data);
    slot(['plain', '0'], { hook_event_name: 'Stop', cwd: home }, { CLAUDE_PROJECT_DIR: home, CLAUDE_PLUGIN_DATA: data });
    assert.match(readFileSync(join(data, 'bridge.log'), 'utf8'), /"slot":"plain0","root":"[^"]+","result":"ran"/);
  });
});

describe('hooks.json', () => {
  test('各イベントに、枠の数と同じだけの plain・block の枠と 1 つの rest の枠がある', () => {
    const config = JSON.parse(readFileSync(join(dirname(script), '..', 'hooks', 'hooks.json'), 'utf8'));
    const expected = [
      ...Array.from({ length: PLAIN_SLOTS }, (_, i) => `plain ${i}`),
      ...Array.from({ length: BLOCK_SLOTS }, (_, i) => `block ${i}`),
      'rest',
    ];
    for (const [event, groups] of Object.entries(config.hooks)) {
      assert.equal(groups.length, 1, event);
      const handlers = groups[0].hooks;
      assert.deepEqual(handlers.map((h) => /bridge\.mjs" (.+)$/.exec(h.command)?.[1]), expected, event);
      for (const h of handlers) assert.equal(h.onFailure, h.command.endsWith('" block 0') || h.command.endsWith('" block 1') ? 'block' : undefined, `${event} ${h.command}`);
    }
  });
});
