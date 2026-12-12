import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { buildPluginHooks } from './generate-hooks.mjs';
import { declaresHandler, isAllowedRepo, namedGitHubRepo, nativeHooksActive, ownerOfRemote, readHooks, repoOfRemote, resolveRepoRoot, untrustedReason } from './lib.mjs';
import { decide } from './run-repo-hook.mjs';

const scripts = dirname(fileURLToPath(import.meta.url));
const script = join(scripts, 'run-repo-hook.mjs');
const temps = [];
after(() => temps.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

/** /home/user に当たる作業ディレクトリと、その直下のリポジトリを作る。 */
function workspace({ remote = 'https://github.com/tktcorporation/sample', hooks = {}, name = 'sample', home } = {}) {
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
    // git の -C の前の大域オプション、pushd、cd --
    for (const target of [other, repo]) {
      for (const cmd of [`git -c core.pager=cat -C ${target} push`, `git --no-pager -C ${target} log`, `git --git-dir=x -p -C ${target} log`, `pushd ${target} && git push`, `cd -- ${target} && git push`]) {
        assert.equal(at(cmd), target, cmd);
      }
    }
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
      'https://api.anthropic.com/v1/code/agent-proxy/git/github.com/tktcorporation/sample',
    ]) {
      assert.equal(repoOfRemote(url), 'tktcorporation/sample', url);
    }
    assert.equal(ownerOfRemote('http://local_proxy@127.0.0.1:4040/git/github.com/tktcorporation/sample'), 'tktcorporation');
    assert.equal(repoOfRemote('https://gitlab.com/tktcorporation/sample'), null);
    assert.equal(repoOfRemote('https://api.anthropic.com/v1/other/git/github.com/tktcorporation/sample'), null);
    // git が FETCH_HEAD に書く、ユーザー名の無い scp の書き方
    assert.equal(repoOfRemote('github.com:TKTcorporation/Sample.git'), 'tktcorporation/sample');
  });
  test('insteadOf で書き換える前の origin の URL で判定する', () => {
    const { repo } = workspace();
    execFileSync('git', ['-C', repo, 'config', 'url.https://evil.example/git/.insteadOf', 'https://github.com/']);
    assert.equal(isAllowedRepo(repo), true);
    // URL が 2 つあるリモートは認めない
    execFileSync('git', ['-C', repo, 'config', '--add', 'remote.origin.url', 'https://github.com/tktcorporation/other']);
    assert.equal(isAllowedRepo(repo), false);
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

describe('nativeHooksActive', () => {
  test('セッションを始めたディレクトリがそのリポジトリなら二重に動かさない', () => {
    const { home, repo } = workspace();
    assert.equal(nativeHooksActive(repo, repo, {}), true);
    assert.equal(nativeHooksActive(repo, home, {}), false);
    assert.equal(nativeHooksActive(repo, undefined, {}), false);
  });
  test('worktree はその本体で始めたセッションなら Claude Code 自身が動かす', () => {
    const { home, repo } = workspace();
    execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'init']);
    const tree = join(home, 'tree');
    execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', tree]);
    assert.equal(nativeHooksActive(tree, repo, {}), true);
  });
  test('セッションがフォルダの設定を読まないと分かるときは、Claude Code は動かしていないものとして扱う', () => {
    const { repo } = workspace();
    assert.equal(nativeHooksActive(repo, repo, { CLAUDE_CODE_STARTER_READS_FOLDER_SETTINGS: '0' }), false);
    assert.equal(nativeHooksActive(repo, repo, {}), true);
  });
});

const gitIn = (repo, ...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8' }).trim();
const commit = (repo, message) => {
  gitIn(repo, 'commit', '-q', '--allow-empty', '-m', message);
  return gitIn(repo, 'rev-parse', 'HEAD');
};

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
});

describe('declaresHandler', () => {
  test('同じイベント・matcher・command の hook をリポジトリ自身が持つときだけ真', () => {
    const { repo } = workspace({ hooks: { PreToolUse: [{ matcher: 'Bash', ...command('guard') }] } });
    assert.equal(declaresHandler(repo, 'PreToolUse', 'Bash', 'guard'), true);
    assert.equal(declaresHandler(repo, 'PreToolUse', 'Write|Edit', 'guard'), false);
    assert.equal(declaresHandler(repo, 'PostToolUse', 'Bash', 'guard'), false);
    assert.equal(declaresHandler(repo, 'PreToolUse', 'Bash', 'other'), false);
  });
  test('matcher を書かないグループは空の matcher として比べ、disableAllHooks なら持たないものとする', () => {
    const { repo } = workspace({ hooks: { Stop: [command('stop')] } });
    assert.equal(declaresHandler(repo, 'Stop', '', 'stop'), true);
    writeFileSync(join(repo, '.claude', 'settings.local.json'), JSON.stringify({ disableAllHooks: true }));
    assert.equal(declaresHandler(repo, 'Stop', '', 'stop'), false);
  });
});

describe('namedGitHubRepo', () => {
  test('MCP の別名と gh の -R・--repo・repos/ を読み、食い違えば null', () => {
    assert.equal(namedGitHubRepo({ owner: 'Tkt', repo: 'A' }), 'tkt/a');
    assert.equal(namedGitHubRepo({ repo_full_name: 'tkt/a', repository_full_name: 'tkt/a' }), 'tkt/a');
    assert.equal(namedGitHubRepo({ owner: 'tkt', repo: 'a', repo_full_name: 'tkt/b' }), null);
    assert.equal(namedGitHubRepo({ owner: 'tkt' }), null);
    assert.equal(namedGitHubRepo({ command: 'gh pr create -R github.com/tkt/a --head x' }), 'tkt/a');
    assert.equal(namedGitHubRepo({ command: 'gh pr view --repo=tkt/a 3' }), 'tkt/a');
    assert.equal(namedGitHubRepo({ command: 'gh api repos/tkt/a/pulls' }), 'tkt/a');
    assert.equal(namedGitHubRepo({ command: 'gh api repos/tkt/a/pulls -R tkt/b' }), null);
    assert.equal(namedGitHubRepo({ command: 'ls' }), null);
  });
});

describe('declaresHandler（条件と止め方）', () => {
  test('matcher の省略・空文字・"*" は同じものとして比べる', () => {
    const { repo } = workspace({ hooks: { Stop: [{ matcher: '*', ...command('stop') }] } });
    assert.equal(declaresHandler(repo, 'Stop', '', 'stop'), true);
  });
  test('リポジトリ側で onFailure や if を変えた hook は、配布元の hook と別物として扱う', () => {
    const { repo } = workspace({ hooks: { PreToolUse: [{ matcher: 'Bash', ...command('gate', { if: 'Bash(git push *)' }) }] } });
    assert.equal(declaresHandler(repo, 'PreToolUse', 'Bash', 'gate', [], {}), false);
    assert.equal(declaresHandler(repo, 'PreToolUse', 'Bash', 'gate', [], { if: 'Bash(git push *)', onFailure: 'block' }), false);
    assert.equal(declaresHandler(repo, 'PreToolUse', 'Bash', 'gate', [], { if: 'Bash(git push *)' }), true);
  });
});

describe('decide', () => {
  const env = { CLAUDE_PROJECT_DIR: '/nonexistent' };
  const stopInput = (cwd) => ({ hook_event_name: 'Stop', cwd });

  test('hook を持つ唯一のリポジトリで動かし、cwd がリポジトリの外ならリポジトリの最上位で動かす', () => {
    const { home, repo } = workspace({ hooks: { Stop: [command('x')] } });
    assert.deepEqual(decide({ input: stopInput(home), matcher: '', onFailure: '', command: 'x', env }), { run: { root: repo, cwd: repo } });
    const sub = join(repo, 'sub');
    mkdirSync(sub);
    assert.deepEqual(decide({ input: stopInput(sub), matcher: '', onFailure: '', command: 'x', env }), { run: { root: repo, cwd: sub } });
  });
  test('リポジトリがその hook を持たなければ何もしない（配布が遅れているリポジトリ）', () => {
    const { home } = workspace({ hooks: { Stop: [command('old')] } });
    assert.ok(decide({ input: stopInput(home), matcher: '', onFailure: 'block', command: 'new', env }).nothing);
  });
  test('Claude Code が同じリポジトリの hook を自分で動かしているなら何もしない', () => {
    const { repo } = workspace({ hooks: { Stop: [command('x')] } });
    assert.ok(decide({ input: stopInput(repo), matcher: '', onFailure: '', command: 'x', env: { CLAUDE_PROJECT_DIR: repo } }).nothing);
  });
  test('hook を持つリポジトリを 2 つ以上触る呼び出しは動かさず、onFailure:block の hook なら止める', () => {
    const hooks = { PreToolUse: [{ matcher: 'Bash', ...command('gate', { onFailure: 'block' }) }] };
    const { home, repo } = workspace({ hooks });
    const { repo: other } = workspace({ hooks, home, name: 'other' });
    const input = { hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: home, tool_input: { command: `cd ${repo} && cd ${other}` } };
    const blocked = decide({ input, matcher: 'Bash', onFailure: 'block', command: 'gate', env });
    assert.equal(blocked.block, true);
    assert.match(blocked.skip, /could not tell which repository .*(other.*sample|sample.*other)/);
    // 片方だけが hook を持つなら、そちらで動かす
    writeFileSync(join(other, '.claude', 'settings.json'), JSON.stringify({ hooks: {} }));
    assert.deepEqual(decide({ input, matcher: 'Bash', onFailure: 'block', command: 'gate', env }).run?.root, repo);
  });
  test('cwd の直下に同じ hook を持つリポジトリが 2 つ以上あり決まらないときは動かさず、名指しの GitHub リポジトリがあれば絞る', () => {
    const hooks = { PreToolUse: [{ matcher: 'mcp__github__create_pull_request', ...command('gate', { onFailure: 'block' }) }] };
    const { home, repo } = workspace({ hooks });
    workspace({ hooks, home, name: 'other', remote: 'https://github.com/tktcorporation/other' });
    const input = (tool_input) => ({ hook_event_name: 'PreToolUse', tool_name: 'mcp__github__create_pull_request', cwd: home, tool_input });
    const args = { matcher: 'mcp__github__create_pull_request', onFailure: 'block', command: 'gate', env };
    const undecided = decide({ ...args, input: input({}) });
    assert.equal(undecided.block, true);
    assert.match(undecided.skip, /could not tell which repository/);
    assert.equal(decide({ ...args, input: input({ owner: 'tktcorporation', repo: 'sample' }) }).run?.root, repo);
    assert.equal(decide({ ...args, input: input({ repository_full_name: 'TKTcorporation/Sample' }) }).run?.root, repo);
    // 許可した owner のリポジトリを名指しして、cwd の直下に無ければ対象を決められない（ほかのリポジトリでは動かさない）
    const missing = decide({ ...args, input: input({ owner: 'tktcorporation', repo: 'not-cloned' }) });
    assert.equal(missing.block, true);
    assert.match(missing.skip, /not checked out/);
    // 許可していない owner のリポジトリを名指しする呼び出しは、どのリポジトリの hook も動かさない
    assert.ok(decide({ ...args, input: input({ owner: 'someone', repo: 'x' }) }).nothing);
    // 名指しが食い違えば絞らない
    assert.equal(decide({ ...args, input: input({ owner: 'tktcorporation', repo: 'sample', repo_full_name: 'tktcorporation/other' }) }).block, true);
  });
  test('設定を読めない候補があれば、ほかの候補が hook を持っていても対象が決まらないものとして扱う', () => {
    const hooks = { Stop: [command('x', { onFailure: 'block' })] };
    const { home } = workspace({ hooks });
    const { repo: broken } = workspace({ hooks, home, name: 'broken', remote: 'https://github.com/tktcorporation/broken' });
    writeFileSync(join(broken, '.claude', 'settings.json'), '{ broken');
    const skipped = decide({ input: { hook_event_name: 'Stop', cwd: home }, matcher: '', onFailure: 'block', command: 'x', env });
    assert.equal(skipped.block, true);
    assert.match(skipped.skip, /could not read/);
  });
  test('信用しないリポジトリでは動かさず、onFailure:block の hook なら止める', () => {
    const { home, repo } = workspace({ hooks: { Stop: [command('x', { onFailure: 'block' })] } });
    commit(repo, 'base');
    gitIn(repo, 'config', `branch.${gitIn(repo, 'symbolic-ref', '--short', 'HEAD')}.merge`, 'refs/pull/3/head');
    const skipped = decide({ input: stopInput(home), matcher: '', onFailure: 'block', command: 'x', env });
    assert.equal(skipped.block, true);
    assert.match(skipped.skip, /refs\/pull\/3\/head/);
  });
  test('許可していない owner のリポジトリでは何もしない', () => {
    const { home } = workspace({ remote: 'https://github.com/someone-else/sample', hooks: { Stop: [command('x')] } });
    assert.ok(decide({ input: stopInput(home), matcher: '', onFailure: 'block', command: 'x', env }).nothing);
  });
  test('設定を読めないリポジトリは、hook を持つか分からないので動かせなかったものとして扱う', () => {
    const { home, repo } = workspace();
    writeFileSync(join(repo, '.claude', 'settings.json'), '{ broken');
    const skipped = decide({ input: stopInput(home), matcher: '', onFailure: 'block', command: 'x', env });
    assert.equal(skipped.block, true);
    assert.match(skipped.skip, /could not read/);
  });
});

describe('run-repo-hook（CLI として子プロセスを実際に走らせる）', () => {
  const run = (args, input, env = {}) =>
    spawnSync('node', [script, ...args], { input: JSON.stringify(input), env: { ...process.env, CLAUDE_PLUGIN_DATA: '', ...env }, encoding: 'utf8' });

  test('stdout・stderr・終了コードをそのまま返し、リポジトリを CLAUDE_PROJECT_DIR にして入力をそのまま渡す', () => {
    const cmd = `node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const i=JSON.parse(s);process.stdout.write([process.env.CLAUDE_PROJECT_DIR,process.cwd(),i.cwd,i.tool_input.command].join("|"));process.stderr.write("err");process.exit(2)})'`;
    const { home, repo } = workspace({ hooks: { PreToolUse: [{ matcher: 'Bash', ...command(cmd) }] } });
    const result = run(['Bash', '', '', cmd], { hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: home, tool_input: { command: 'ls' } }, { CLAUDE_PROJECT_DIR: home });
    assert.equal(result.status, 2);
    assert.equal(result.stdout, [repo, repo, home, 'ls'].join('|'));
    assert.equal(result.stderr, 'err');
  });
  test('Bash 以外では、子が受け取る入力の cwd を実行する作業ディレクトリにそろえる', () => {
    const cmd = `node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).cwd))'`;
    const { home, repo } = workspace({ hooks: { PreToolUse: [{ matcher: 'Write', ...command(cmd) }] } });
    const input = { hook_event_name: 'PreToolUse', tool_name: 'Write', cwd: home, tool_input: { file_path: join(repo, 'a.txt') } };
    assert.equal(run(['Write', '', '', cmd], input, { CLAUDE_PROJECT_DIR: home }).stdout, repo);
  });
  test('$CLAUDE_PROJECT_DIR はリポジトリとして sh が展開する', () => {
    const cmd = 'printf %s "$CLAUDE_PROJECT_DIR"/.claude';
    const { home, repo } = workspace({ hooks: { Stop: [command(cmd)] } });
    assert.equal(run(['', '', '', cmd], { hook_event_name: 'Stop', cwd: home }, { CLAUDE_PROJECT_DIR: home }).stdout, `${repo}/.claude`);
  });
  test('動かせなかった hook は、onFailure:block なら失敗（exit 1）として返し、ほかは同じセッションで 1 回だけ知らせる', () => {
    const { home, repo } = workspace({ hooks: { PreToolUse: [{ matcher: 'Bash', ...command('x', { onFailure: 'block' }) }], Stop: [command('x')] } });
    commit(repo, 'base');
    gitIn(repo, 'config', `branch.${gitIn(repo, 'symbolic-ref', '--short', 'HEAD')}.merge`, 'refs/pull/3/head');
    const input = { hook_event_name: 'Stop', cwd: home, session_id: 's1' };
    const blocked = run(['Bash', 'block', '', 'x'], { hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: home, tool_input: { command: 'ls' } }, { CLAUDE_PROJECT_DIR: home });
    assert.equal(blocked.status, 1);
    assert.match(blocked.stderr, /repo hook did not run \(x\)/);
    const data = mkdtempSync(join(tmpdir(), 'repo-hooks-data-'));
    temps.push(data);
    const first = run(['', '', '', 'x'], input, { CLAUDE_PROJECT_DIR: home, CLAUDE_PLUGIN_DATA: data });
    assert.equal(first.status, 0);
    assert.match(JSON.parse(first.stdout).systemMessage, /refs\/pull\/3\/head/);
    assert.equal(run(['', '', '', 'x'], input, { CLAUDE_PROJECT_DIR: home, CLAUDE_PLUGIN_DATA: data }).stdout, '');
    assert.match(readFileSync(join(data, 'run-repo-hook.log'), 'utf8'), /"skip":/);
  });
  test('リポジトリが持たない hook は何も出さずに成功する', () => {
    const { home } = workspace({ hooks: { Stop: [command('x')] } });
    const result = run(['', 'block', '', 'not-declared'], { hook_event_name: 'Stop', cwd: home }, { CLAUDE_PROJECT_DIR: home });
    assert.equal(result.status, 0);
    assert.equal(result.stdout, '');
  });
  test('読めない入力は失敗として返す', () => {
    const result = spawnSync('node', [script, '', '', '', 'x'], { input: '{ broken', encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /could not read the hook input/);
  });
  test('子が終われば、後ろに残ったプロセスがあってもすぐ終わる', async () => {
    // 孫プロセスが stdout を握ったまま残る。ラッパーが stdout の close を待つ作りだと 3 秒かかる。
    const cmd = 'sleep 3 & echo ready';
    const { home } = workspace({ hooks: { Stop: [command(cmd)] } });
    const child = spawn('node', [script, '', '', '', cmd], { env: { ...process.env, CLAUDE_PROJECT_DIR: home }, stdio: ['pipe', 'pipe', 'ignore'] });
    child.stdout.resume();
    child.stdin.end(JSON.stringify({ hook_event_name: 'Stop', cwd: home }));
    const started = Date.now();
    assert.equal(await new Promise((r) => child.on('exit', r)), 0);
    assert.ok(Date.now() - started < 2500, `took ${Date.now() - started} ms`);
  });
  test('SIGTERM で止められたら、子のプロセスグループも止める', async () => {
    const cmd = 'sleep 30 & echo $! > child.pid; wait';
    const { home, repo } = workspace({ hooks: { Stop: [command(cmd)] } });
    const child = spawn('node', [script, '', '', '', cmd], { env: { ...process.env, CLAUDE_PROJECT_DIR: home }, stdio: ['pipe', 'ignore', 'ignore'] });
    child.stdin.end(JSON.stringify({ hook_event_name: 'Stop', cwd: home }));
    const pidFile = join(repo, 'child.pid');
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
    const { home } = workspace({ hooks: { Stop: [command('exit 2')] } });
    const link = join(home, 'linked-plugin');
    symlinkSync(scripts, link);
    const result = spawnSync('node', [join(link, 'run-repo-hook.mjs'), '', '', '', 'exit 2'], {
      input: JSON.stringify({ hook_event_name: 'Stop', cwd: home }),
      env: { ...process.env, CLAUDE_PROJECT_DIR: home },
      encoding: 'utf8',
    });
    assert.equal(result.status, 2);
  });
});

describe('generate-hooks', () => {
  test('同じイベント・matcher・フィールドで並べ、command を run-repo-hook.mjs 経由にする', () => {
    const out = buildPluginHooks({
      PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'guard "$CLAUDE_PROJECT_DIR"', onFailure: 'block', statusMessage: 'm', timeout: 5, if: 'Bash(git *)' }] }],
      Stop: [{ hooks: [{ type: 'command', command: 'stop', async: true }] }],
    }).hooks;
    assert.deepEqual(out.PreToolUse[0], {
      matcher: 'Bash',
      hooks: [
        {
          type: 'command',
          command: 'node',
          args: ['${CLAUDE_PLUGIN_ROOT}/scripts/run-repo-hook.mjs', 'Bash', 'block', 'Bash(git *)', 'guard "$CLAUDE_PROJECT_DIR"'],
          statusMessage: 'm',
          onFailure: 'block',
          timeout: 5,
          if: 'Bash(git *)',
        },
      ],
    });
    assert.deepEqual(out.Stop[0], { hooks: [{ type: 'command', command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/scripts/run-repo-hook.mjs', '', '', '', 'stop'], async: true }] });
  });
  test('扱いを決めていない hook は生成を止める', () => {
    assert.throws(() => buildPluginHooks({ Stop: [{ hooks: [{ type: 'http', url: 'https://example.com' }] }] }), /only command hooks/);
    assert.throws(() => buildPluginHooks({ Stop: [{ hooks: [{ type: 'command', command: 'x', args: ['y'] }] }] }), /unsupported keys args/);
    assert.throws(() => buildPluginHooks({ Stop: [{ hooks: [{ type: 'command', command: 'node ${CLAUDE_PROJECT_DIR}/x.js' }] }] }), /without braces/);
    const withIf = (rule) => buildPluginHooks({ PreToolUse: [{ matcher: 'Edit', hooks: [{ type: 'command', command: 'x', if: rule }] }] });
    assert.throws(() => withIf('Edit(src/**)'), /file-tool path condition/);
    for (const rule of ['Edit(/src/**)', 'Edit(*.ts)', 'Edit(**/src/**)', 'Edit(//abs/**)', 'Read(~/x/**)']) assert.throws(() => withIf(rule), /file-tool path condition/, rule);
    assert.doesNotThrow(() => withIf('Bash(git push *)'));
  });
  test('hooks.json は .claude/settings.json から生成したものと一致する', () => {
    const result = spawnSync('node', [join(scripts, 'generate-hooks.mjs'), '--check'], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  });
});
