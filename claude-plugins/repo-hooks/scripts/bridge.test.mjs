import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  AS_BASH,
  bridge,
  classifyStdout,
  isAllowedRepo,
  matches,
  mergeResults,
  nativeHooksActive,
  ownerOfRemote,
  readHooks,
  resolveRepoRoot,
  selectEntries,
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
  test('PreToolUse・PermissionRequest の Bash の matcher は Monitor にも当てる', () => {
    const { run } = selectEntries(hooks, { hook_event_name: 'PreToolUse', tool_name: 'Monitor' });
    assert.deepEqual(run.map((e) => e.command), ['echo bash']);
    assert.equal(run[0][AS_BASH], true);
    const direct = selectEntries({ PreToolUse: [{ matcher: 'Bash|Monitor', ...command('both') }] }, { hook_event_name: 'PreToolUse', tool_name: 'Monitor' });
    assert.equal(direct.run[0][AS_BASH], undefined);
    assert.deepEqual(selectEntries(hooks, { hook_event_name: 'PostToolUse', tool_name: 'Monitor' }).run, []);
  });
  test('同じ command の hook は 1 回だけ実行する', () => {
    const { run } = selectEntries({ Stop: [command('same'), command('same'), command('same', { args: ['a'] })] }, { hook_event_name: 'Stop' });
    assert.equal(run.length, 2);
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

describe('mergeResults', () => {
  const ok = (stdout, entry = {}) => ({ entry: { command: 'x', ...entry }, code: 0, stdout, stderr: '', timedOut: false });
  test('deny は allow に勝ち、理由は deny のものだけを残す', () => {
    const merged = mergeResults('PreToolUse', [
      ok(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', permissionDecisionReason: 'fine' } })),
      ok(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'no' } })),
    ]);
    assert.equal(merged.exitCode, 0);
    assert.deepEqual(JSON.parse(merged.stdout).hookSpecificOutput, {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: 'no',
    });
  });
  test('文脈は連結し、UserPromptSubmit の素の stdout も文脈にする', () => {
    const merged = mergeResults('UserPromptSubmit', [
      ok('plain note\n'),
      ok(JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: 'json note' } })),
    ]);
    assert.equal(JSON.parse(merged.stdout).hookSpecificOutput.additionalContext, 'plain note\n\njson note');
  });
  const exit2 = (stderr, stdout = '') => ({ entry: { command: 'x' }, code: 2, stdout, stderr, timedOut: false });
  test('PreToolUse の exit 2 は deny にし、stderr を理由にする', () => {
    const merged = mergeResults('PreToolUse', [
      ok(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', permissionDecisionReason: 'fine' } })),
      exit2('BLOCKED: nope\n'),
    ]);
    assert.equal(merged.exitCode, 0);
    assert.deepEqual(JSON.parse(merged.stdout).hookSpecificOutput, {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: 'BLOCKED: nope',
    });
  });
  test('PermissionRequest の exit 2 は判断ではないので知らせるだけ、onFailure:block の失敗は deny にする', () => {
    const soft = mergeResults('PermissionRequest', [exit2('nope')]);
    assert.deepEqual(JSON.parse(soft.stdout), { systemMessage: 'nope' });
    const fail = { entry: { command: 'gate', onFailure: 'block' }, code: 1, stdout: '', stderr: '', timedOut: false };
    const hard = JSON.parse(mergeResults('PermissionRequest', [fail]).stdout);
    assert.equal(hard.hookSpecificOutput.decision.behavior, 'deny');
  });
  test('Stop の exit 2 と JSON の block は decision:block にまとめる', () => {
    const merged = mergeResults('Stop', [exit2('stop', JSON.stringify({ continue: false, stopReason: 'halt' })), ok(JSON.stringify({ decision: 'block', reason: 'more' }))]);
    assert.equal(merged.exitCode, 0);
    assert.deepEqual(JSON.parse(merged.stdout), { continue: false, decision: 'block', reason: 'stop\n\nmore', stopReason: 'halt' });
  });
  test('Notification など JSON で止められないイベントの exit 2 は exit 2 で返す', () => {
    assert.deepEqual(mergeResults('PreCompact', [exit2('no compact')]), { exitCode: 2, stdout: '', stderr: 'no compact' });
  });
  test('onFailure:block の失敗は止め、それ以外の失敗は知らせるだけ', () => {
    const fail = (entry) => ({ entry: { command: 'gate', ...entry }, code: 1, stdout: '', stderr: 'boom', timedOut: false });
    assert.equal(mergeResults('UserPromptSubmit', [fail({ onFailure: 'block' })]).exitCode, 0);
    assert.equal(JSON.parse(mergeResults('UserPromptSubmit', [fail({ onFailure: 'block' })]).stdout).decision, 'block');
    assert.equal(mergeResults('SessionStart', [fail({ onFailure: 'block' })]).exitCode, 2);
    const soft = mergeResults('PreToolUse', [fail({})]);
    assert.equal(soft.exitCode, 0);
    assert.match(JSON.parse(soft.stdout).systemMessage, /exited with 1: gate/);
  });
  test('0・2 以外の exit でも正しい JSON は使う（onFailure:block のときは止める）', () => {
    const allowJson = JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' } });
    const exit1 = (entry) => ({ entry: { command: 'x', ...entry }, code: 1, stdout: allowJson, stderr: '', timedOut: false });
    assert.equal(JSON.parse(mergeResults('PreToolUse', [exit1({})]).stdout).hookSpecificOutput.permissionDecision, 'allow');
    assert.equal(JSON.parse(mergeResults('PreToolUse', [exit1({ onFailure: 'block' })]).stdout).hookSpecificOutput.permissionDecision, 'deny');
  });
  test('Stop でスクリプトが無いときの exit 2 は止めずに知らせる', () => {
    const merged = mergeResults('Stop', [exit2('sh: 0: cannot open .claude/hooks/x.sh: No such file')]);
    assert.deepEqual(Object.keys(JSON.parse(merged.stdout)), ['systemMessage']);
    assert.equal(JSON.parse(mergeResults('Stop', [exit2('keep going')]).stdout).decision, 'block');
  });
  test('PermissionDenied・Notification の exit 2 は捨てる', () => {
    assert.deepEqual(mergeResults('PermissionDenied', [exit2('x')]), { exitCode: 0, stdout: '', stderr: '' });
  });
  test('シグナルで止まった hook はシグナル名を知らせる', () => {
    const killed = { entry: { command: 'x' }, code: null, signal: 'SIGKILL', stdout: '', stderr: '', timedOut: false };
    assert.match(JSON.parse(mergeResults('Stop', [killed]).stdout).systemMessage, /was killed by SIGKILL/);
  });
  test('Stop では onFailure:block を無視して知らせるだけにする', () => {
    const fail = { entry: { command: 'gate', onFailure: 'block' }, code: 1, stdout: '', stderr: '', timedOut: false };
    const merged = mergeResults('Stop', [fail]);
    assert.equal(merged.exitCode, 0);
    assert.deepEqual(Object.keys(JSON.parse(merged.stdout)), ['systemMessage']);
  });
  test('壊れた JSON は失敗として扱い、onFailure:block なら止める', () => {
    const bad = { entry: { command: 'gate', onFailure: 'block' }, code: 0, stdout: '{nope}', stderr: '', timedOut: false };
    assert.equal(JSON.parse(mergeResults('PreToolUse', [bad]).stdout).hookSpecificOutput.permissionDecision, 'deny');
  });
  test('defer は ask より強く、PreToolUse の古い decision も権限として比べる', () => {
    const merged = mergeResults('PreToolUse', [
      ok(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask' } })),
      ok(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'defer' } })),
    ]);
    assert.equal(JSON.parse(merged.stdout).hookSpecificOutput.permissionDecision, 'defer');
    const legacy = mergeResults('PreToolUse', [
      ok(JSON.stringify({ decision: 'block', reason: 'old' })),
      ok(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' } })),
    ]);
    assert.deepEqual(JSON.parse(legacy.stdout), {
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'old' },
    });
  });
  test('updatedInput が食い違えば設定の順で最後のものを使い、許可を確認にする', () => {
    const upd = (command) =>
      ok(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput: { command } } }));
    assert.deepEqual(JSON.parse(mergeResults('PreToolUse', [upd('a')]).stdout).hookSpecificOutput.updatedInput, { command: 'a' });
    assert.deepEqual(JSON.parse(mergeResults('PreToolUse', [upd('a'), upd('a')]).stdout).hookSpecificOutput.updatedInput, { command: 'a' });
    const both = JSON.parse(mergeResults('PreToolUse', [upd('a'), upd('b')]).stdout);
    assert.deepEqual(both.hookSpecificOutput, { hookEventName: 'PreToolUse', permissionDecision: 'ask', updatedInput: { command: 'b' } });
    assert.match(both.systemMessage, /2 hooks returned different updatedInput; repo-hooks used the last one/);
    const noDecision = (command) => ok(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: { command } } }));
    assert.equal(JSON.parse(mergeResults('PreToolUse', [noDecision('a'), noDecision('b')]).stdout).hookSpecificOutput.permissionDecision, 'ask');
    const deny = ok(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny' } }));
    assert.equal(JSON.parse(mergeResults('PreToolUse', [upd('a'), upd('b'), deny]).stdout).hookSpecificOutput.permissionDecision, 'deny');
  });
  test('PermissionRequest の許可が食い違えば判断を返さず、拒否は理由と interrupt をまとめる', () => {
    const decide = (decision) => ok(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } }));
    const allows = JSON.parse(mergeResults('PermissionRequest', [decide({ behavior: 'allow', updatedInput: { command: 'a' } }), decide({ behavior: 'allow' })]).stdout);
    assert.equal(allows.hookSpecificOutput, undefined);
    const denies = JSON.parse(
      mergeResults('PermissionRequest', [decide({ behavior: 'deny', message: 'one' }), decide({ behavior: 'deny', message: 'two', interrupt: true })]).stdout,
    );
    assert.deepEqual(denies.hookSpecificOutput.decision, { behavior: 'deny', message: 'one\n\ntwo', interrupt: true });
  });
  test('型の違う項目を持つ出力は丸ごと失敗にし、ほかの hook の deny は残す', () => {
    const merged = JSON.parse(
      mergeResults('PreToolUse', [
        ok(JSON.stringify({ terminalSequence: 1, hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: 'oops' } })),
        exit2('no'),
      ]).stdout,
    );
    assert.deepEqual(merged.hookSpecificOutput, { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'no' });
    assert.match(merged.systemMessage, /does not match the schema/);
    const gate = { entry: { command: 'gate', onFailure: 'block' }, code: 0, stdout: JSON.stringify({ continue: 'no' }), stderr: '', timedOut: false };
    assert.equal(JSON.parse(mergeResults('PreToolUse', [gate]).stdout).hookSpecificOutput.permissionDecision, 'deny');
  });
  test('出力を握ったままの孫プロセスを残した hook は、allow を出していても止める', () => {
    const allow = JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' } });
    const quiet = { entry: { command: 'x' }, code: 0, stdout: allow, stderr: '', timedOut: false, quiet: true };
    const merged = JSON.parse(mergeResults('PreToolUse', [quiet]).stdout);
    assert.equal(merged.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(merged.hookSpecificOutput.permissionDecisionReason, /stdio went quiet/);
    // 何も出力していなければ止めない。Stop など止める判断にならないイベントでは読めた分を使い、知らせるだけにする。
    assert.equal(mergeResults('PreToolUse', [{ ...quiet, stdout: '' }]).stdout.includes('deny'), false);
    const stop = JSON.parse(mergeResults('Stop', [{ ...quiet, stdout: '' }]).stdout);
    assert.equal(stop.decision, undefined);
    assert.match(stop.systemMessage, /holding its output/);
    const context = JSON.parse(mergeResults('SessionStart', [{ ...quiet, stdout: 'hi' }]).stdout);
    assert.equal(context.hookSpecificOutput.additionalContext, 'hi');
  });
  test('hookEventName の無い hookSpecificOutput は失敗にし、null の項目はその項目だけ捨てる', () => {
    const gate = { entry: { command: 'gate', onFailure: 'block' }, code: 0, stdout: JSON.stringify({ hookSpecificOutput: { permissionDecision: 'allow' } }), stderr: '', timedOut: false };
    assert.equal(JSON.parse(mergeResults('PreToolUse', [gate]).stdout).hookSpecificOutput.permissionDecision, 'deny');
    const withNull = ok(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', updatedToolOutput: null, additionalContext: 'kept' } }));
    assert.deepEqual(JSON.parse(mergeResults('PostToolUse', [withNull]).stdout).hookSpecificOutput, { hookEventName: 'PostToolUse', additionalContext: 'kept' });
  });
  test('別のイベントの hookSpecificOutput は使わない', () => {
    const merged = JSON.parse(mergeResults('PreToolUse', [ok(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', permissionDecision: 'allow' } }))]).stdout);
    assert.equal(merged.hookSpecificOutput, undefined);
    assert.match(merged.systemMessage, /hookEventName PostToolUse on PreToolUse/);
  });
  test('Bash の matcher だけで Monitor に当たった hook の allow と updatedInput は効かせない', () => {
    const asBash = { entry: { command: 'x', [AS_BASH]: true }, code: 0, stderr: '', timedOut: false };
    const allow = mergeResults('PreToolUse', [
      { ...asBash, stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput: { command: 'x' } } }) },
    ]);
    assert.equal(allow.stdout, '');
    const deny = mergeResults('PreToolUse', [{ ...asBash, stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny' } }) }]);
    assert.equal(JSON.parse(deny.stdout).hookSpecificOutput.permissionDecision, 'deny');
  });
  test('{ で始まり } で終わる壊れた JSON は文脈にしない', () => {
    assert.deepEqual(classifyStdout('{not json}'), { kind: 'invalid' });
    const merged = mergeResults('UserPromptSubmit', [ok('{not json}')]);
    assert.equal(JSON.parse(merged.stdout).hookSpecificOutput, undefined);
  });
  test('同じ値・真偽値・配列は合わせて返す', () => {
    const json = (hso) => ok(JSON.stringify({ suppressOutput: true, hookSpecificOutput: { hookEventName: 'CwdChanged', ...hso } }));
    const merged = JSON.parse(mergeResults('CwdChanged', [json({ watchPaths: ['/a'] }), json({ watchPaths: ['/b'] })]).stdout);
    assert.deepEqual(merged.hookSpecificOutput.watchPaths, ['/a', '/b']);
    assert.equal(merged.suppressOutput, true);
  });
  test('MCP の出力の差し替えは文字列・content block の配列も受け付ける', () => {
    const json = (hso) => ok(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', ...hso } }));
    const text = JSON.parse(mergeResults('PostToolUse', [json({ updatedToolOutput: '[redacted]' })]).stdout);
    assert.equal(text.hookSpecificOutput.updatedToolOutput, '[redacted]');
    assert.equal(text.systemMessage, undefined);
    const blocks = [{ type: 'text', text: '[redacted]' }];
    const array = JSON.parse(mergeResults('PostToolUse', [json({ updatedToolOutput: blocks })]).stdout);
    assert.deepEqual(array.hookSpecificOutput.updatedToolOutput, blocks);
    const mcp = JSON.parse(mergeResults('PostToolUse', [json({ updatedMCPToolOutput: blocks })]).stdout);
    assert.deepEqual(mcp.hookSpecificOutput.updatedMCPToolOutput, blocks);
    const wrong = JSON.parse(mergeResults('PostToolUse', [json({ updatedToolOutput: 3 })]).stdout);
    assert.equal(wrong.hookSpecificOutput, undefined);
    assert.match(wrong.systemMessage, /wrong type/);
  });
  test('食い違う出力の差し替えは配列でも合わせず、設定の順で最後のものを使う', () => {
    const json = (hso) => ok(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', ...hso } }));
    const merged = JSON.parse(
      mergeResults('PostToolUse', [json({ updatedToolOutput: [{ type: 'text', text: 'a' }] }), json({ updatedToolOutput: [{ type: 'text', text: 'b' }] })]).stdout,
    );
    assert.deepEqual(merged.hookSpecificOutput.updatedToolOutput, [{ type: 'text', text: 'b' }]);
    assert.match(merged.systemMessage, /different updatedToolOutput/);
  });
  test('キーの順だけが違う値は同じ値として扱う', () => {
    const json = (updatedToolOutput) => ok(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', updatedToolOutput } }));
    const merged = JSON.parse(mergeResults('PostToolUse', [json({ a: 1, b: 2 }), json({ b: 2, a: 1 })]).stdout);
    assert.deepEqual(merged.hookSpecificOutput.updatedToolOutput, { a: 1, b: 2 });
    assert.equal(merged.systemMessage, undefined);
  });
  test('classifierContext は連結して 2,000 文字で切り、terminalSequence はすべて出す', () => {
    const json = (hso, top = {}) => ok(JSON.stringify({ ...top, hookSpecificOutput: { hookEventName: 'PostToolUse', ...hso } }));
    const merged = JSON.parse(mergeResults('PostToolUse', [json({ classifierContext: 'a' }), json({ classifierContext: 'b'.repeat(3000) })]).stdout);
    assert.equal(merged.hookSpecificOutput.classifierContext.length, 2000);
    assert.ok(merged.hookSpecificOutput.classifierContext.startsWith('a\n\nbbb'));
    const bells = JSON.parse(mergeResults('Stop', [ok(JSON.stringify({ terminalSequence: '\u0007' })), ok(JSON.stringify({ terminalSequence: '\u001b]0;t\u0007' }))]).stdout);
    assert.equal(bells.terminalSequence, '\u0007\u001b]0;t\u0007');
  });
  test('各行が JSON の複数行は、出力の項目が無ければ素の文字列、あれば parse 失敗', () => {
    assert.equal(classifyStdout('{"log":1}\n{"log":2}').kind, 'plain');
    assert.equal(classifyStdout('{"log":1}\n{"decision":"block"}').kind, 'invalid');
    const gate = { entry: { command: 'gate', onFailure: 'block' }, code: 0, stdout: '{"log":1}\n{"log":2}', stderr: '', timedOut: false };
    assert.equal(mergeResults('PreToolUse', [gate]).stdout, '');
  });
  test('exit 2 で JSON が止める判断を持つときは、その理由だけを使う', () => {
    const r = { entry: { command: 'x' }, code: 2, stdout: JSON.stringify({ decision: 'block', reason: 'json reason' }), stderr: 'stderr reason', timedOut: false };
    assert.deepEqual(JSON.parse(mergeResults('Stop', [r]).stdout), { decision: 'block', reason: 'json reason' });
    const pre = { ...r, stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'json reason' } }) };
    assert.equal(JSON.parse(mergeResults('PreToolUse', [pre]).stdout).hookSpecificOutput.permissionDecisionReason, 'json reason');
  });
  test('PreCompact は ほかの子が JSON を返しても素の指示を返す', () => {
    const merged = mergeResults('PreCompact', [ok('keep the plan'), ok(JSON.stringify({ suppressOutput: true }))]);
    assert.equal(merged.stdout, 'keep the plan');
  });
  test('PreCompact の素の stdout はそのまま返す', () => {
    assert.deepEqual(mergeResults('PreCompact', [ok('keep the plan')]), { exitCode: 0, stdout: 'keep the plan', stderr: '' });
  });
  test('Stop の decision:block は理由を連結して返す', () => {
    const merged = mergeResults('Stop', [ok(JSON.stringify({ decision: 'block', reason: 'a' })), ok(JSON.stringify({ decision: 'block', reason: 'b' }))]);
    assert.deepEqual(JSON.parse(merged.stdout), { decision: 'block', reason: 'a\n\nb' });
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

describe('bridge（子プロセスを実際に走らせる）', () => {
  test('リポジトリの hook を、リポジトリを CLAUDE_PROJECT_DIR・cwd にして実行する', async () => {
    const { home, repo } = workspace({
      hooks: {
        PreToolUse: [
          {
            matcher: 'Bash',
            hooks: [
              {
                type: 'command',
                command: `node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const i=JSON.parse(s);process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:"PreToolUse",additionalContext:[process.env.CLAUDE_PROJECT_DIR,process.cwd(),i.cwd].join("|")}}))})'`,
              },
            ],
          },
        ],
      },
    });
    const result = await bridge({ hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: home, tool_input: { command: 'ls' } }, { CLAUDE_PROJECT_DIR: home });
    assert.equal(result.exitCode, 0);
    assert.equal(JSON.parse(result.stdout).hookSpecificOutput.additionalContext, [repo, repo, repo].join('|'));
  });
  test('Bash の matcher の hook には Monitor のコマンドを Bash の呼び出しとして渡す', async () => {
    const echoInput = `node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const i=JSON.parse(s);process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:"PreToolUse",additionalContext:i.tool_name+":"+i.tool_input.command}}))})'`;
    const { home } = workspace({ hooks: { PreToolUse: [{ matcher: 'Bash', ...command(echoInput) }] } });
    const result = await bridge(
      { hook_event_name: 'PreToolUse', tool_name: 'Monitor', cwd: home, tool_input: { command: 'tail -f log', description: 'x' } },
      { CLAUDE_PROJECT_DIR: home },
    );
    assert.equal(JSON.parse(result.stdout).hookSpecificOutput.additionalContext, 'Bash:tail -f log');
  });
  test('設定ファイルが読めなければ知らせる', async () => {
    const { home, repo } = workspace();
    writeFileSync(join(repo, '.claude', 'settings.json'), '{ broken');
    const result = await bridge({ hook_event_name: 'Stop', cwd: home }, { CLAUDE_PROJECT_DIR: home });
    assert.match(JSON.parse(result.stdout).systemMessage, /could not read/);
  });
  test('許可した owner でないリポジトリの hook は実行しない', async () => {
    const { home, repo } = workspace({
      remote: 'https://github.com/someone-else/sample',
      hooks: { PreToolUse: [{ matcher: 'Bash', ...command('exit 2') }] },
    });
    const result = await bridge({ hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: home, tool_input: { file_path: join(repo, 'a.ts') } }, {});
    assert.deepEqual(result, { exitCode: 0, stdout: '', stderr: '' });
    assert.equal(resolveRepoRoot({ cwd: home, tool_input: { file_path: join(repo, 'a.ts') } }), null);
  });
  test('hook はカレントディレクトリで動かす', async () => {
    const { repo } = workspace({ hooks: { Stop: [command('node -e \'process.stdout.write(JSON.stringify({systemMessage:process.cwd()}))\'')] } });
    const sub = join(repo, 'sub');
    mkdirSync(sub);
    const result = await bridge({ hook_event_name: 'Stop', cwd: sub }, {});
    assert.equal(JSON.parse(result.stdout).systemMessage, sub);
  });
  test('リポジトリで始めたセッションでは実行しない（Claude Code 自身が動かす）', async () => {
    const { repo } = workspace({ hooks: { PreToolUse: [{ matcher: 'Bash', ...command('exit 2') }] } });
    const result = await bridge({ hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: repo }, { CLAUDE_PROJECT_DIR: repo });
    assert.equal(result.exitCode, 0);
  });
  test('CLI として exit 2 と stderr をそのまま返す', () => {
    const { home } = workspace({ hooks: { SessionStart: [command('echo "BLOCKED: guarded" >&2; exit 2')] } });
    const run = spawnSync('node', [script], {
      input: JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup', cwd: home }),
      env: { ...process.env, CLAUDE_PROJECT_DIR: home },
      encoding: 'utf8',
    });
    assert.equal(run.status, 2);
    assert.equal(run.stderr, 'BLOCKED: guarded');
  });
  test('timeout で孫プロセスごと止め、onFailure:block なら止める', async () => {
    const { home } = workspace({
      hooks: { PreToolUse: [{ matcher: 'Bash', ...command('node -e "setTimeout(()=>{},20000)"; true', { timeout: 1, onFailure: 'block' }) }] },
    });
    const started = Date.now();
    const result = await bridge({ hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: home }, { CLAUDE_PROJECT_DIR: home });
    assert.ok(Date.now() - started < 5000, `took ${Date.now() - started} ms`);
    assert.match(JSON.parse(result.stdout).hookSpecificOutput.permissionDecisionReason, /timed out/);
  });
  test('args つきの hook はシェルを通さず実行する', async () => {
    const { home, repo } = workspace({
      hooks: {
        SessionStart: [
          { hooks: [{ type: 'command', command: 'node', args: ['-e', 'process.stdout.write("$HOME " + process.argv[1])', '${CLAUDE_PROJECT_DIR}'] }] },
        ],
      },
    });
    const result = await bridge({ hook_event_name: 'SessionStart', cwd: home }, { CLAUDE_PROJECT_DIR: home });
    // シェルを通らないので $HOME は展開されず、${CLAUDE_PROJECT_DIR} は中継が置き換える
    assert.equal(result.exitCode, 0);
    assert.equal(JSON.parse(result.stdout).hookSpecificOutput.additionalContext, `$HOME ${repo}`);
  });
  test('async の hook は待たず、結果も使わない', async () => {
    const { home } = workspace({ hooks: { Stop: [command('sleep 5; exit 2', { async: true })] } });
    const started = Date.now();
    const result = await bridge({ hook_event_name: 'Stop', cwd: home }, { CLAUDE_PROJECT_DIR: home });
    assert.ok(Date.now() - started < 2000);
    assert.equal(result.exitCode, 0);
  });
  test('入力が大きくても、入力を読まない async の hook を待たない', () => {
    const { home } = workspace({ hooks: { PostToolUse: [command('sleep 8', { async: true })] } });
    const started = Date.now();
    const run = spawnSync('node', [script], {
      input: JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: 'Read', cwd: home, tool_response: 'x'.repeat(300_000) }),
      env: { ...process.env, CLAUDE_PROJECT_DIR: home },
      encoding: 'utf8',
    });
    assert.equal(run.status, 0);
    assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);
  });
  test('子が終わって出力の残りを待つ間に timeout が来ても、終わった結果を使う', async () => {
    const { home } = workspace({
      hooks: { SessionStart: [command('(sleep 3 &) ; echo ready', { timeout: 1, onFailure: 'block' })] },
    });
    // 孫が stdout を持ったまま残るので close は来ず、2 秒の待ちより先に 1 秒の timeout が来る
    const result = await bridge({ hook_event_name: 'SessionStart', cwd: home }, { CLAUDE_PROJECT_DIR: home });
    assert.equal(result.exitCode, 0);
    assert.equal(JSON.parse(result.stdout).hookSpecificOutput.additionalContext, 'ready');
  });
  test('中継が SIGTERM で止められたら、子のプロセスグループも止める', async () => {
    const { home } = workspace({ hooks: { SessionStart: [command('sleep 30 & echo $! > child.pid; wait')] } });
    const child = spawn('node', [script], { env: { ...process.env, CLAUDE_PROJECT_DIR: home }, stdio: ['pipe', 'ignore', 'ignore'] });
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
    const run = spawnSync('node', [join(link, 'bridge.mjs')], {
      input: JSON.stringify({ hook_event_name: 'SessionStart', cwd: home }),
      env: { ...process.env, CLAUDE_PROJECT_DIR: home },
      encoding: 'utf8',
    });
    assert.equal(run.status, 2);
  });
  test('記録先があれば判断を bridge.log に残す', async () => {
    const { home } = workspace({ hooks: { Stop: [command('true')] } });
    const data = mkdtempSync(join(tmpdir(), 'repo-hooks-data-'));
    temps.push(data);
    await bridge({ hook_event_name: 'Stop', cwd: home }, { CLAUDE_PROJECT_DIR: home, CLAUDE_PLUGIN_DATA: data });
    assert.match(readFileSync(join(data, 'bridge.log'), 'utf8'), /"result":"ran:1"/);
  });
});
