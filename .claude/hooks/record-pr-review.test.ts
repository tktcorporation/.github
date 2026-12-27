import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fakeGitHubCheckout, neutralEnv } from './fake-github-checkout.ts';
import type { FakeGitHubCheckout } from './fake-github-checkout.ts';
import { externalReviewFile, readRounds } from './review-count.ts';
import { readReviewEvidence } from './review-evidence.ts';

const script = join(import.meta.dir, 'record-pr-review.ts');

let root = '';
/** git だけを置いた PATH。codex の有無を実行環境に左右されずに決める。 */
let withoutCodex = '';
/** git と、`codex login status` が成功する偽の codex を置いた PATH。 */
let withCodex = '';

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'record-pr-review-'));
  const gitPath = Bun.which('git');
  if (gitPath === null) throw new Error('git が PATH にありません');
  withoutCodex = join(root, 'bin-without-codex');
  withCodex = join(root, 'bin-with-codex');
  for (const dir of [withoutCodex, withCodex]) {
    await mkdir(dir);
    await symlink(gitPath, join(dir, 'git'));
  }
  await writeFile(join(withCodex, 'codex'), '#!/bin/sh\nexit 0\n');
  await chmod(join(withCodex, 'codex'), 0o755);
});

afterAll(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});

function record(repo: FakeGitHubCheckout, path: string, ...args: string[]) {
  const result = Bun.spawnSync([process.execPath, script, ...args], {
    cwd: repo.cwd,
    env: { ...neutralEnv(), ...repo.env, PATH: path },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return {
    code: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

const ledger = (repo: FakeGitHubCheckout): { rounds: string[] }[] => {
  const file = join(repo.cwd, '.git', 'claude', 'pr-review', 'attestations.jsonl');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
};

describe('record-pr-review.ts の fallback', () => {
  test('codex CLI が PATH に無ければ、fallback の 0 件のラウンドで収束して証跡を書く', async () => {
    const repo = await fakeGitHubCheckout(root);
    expect(record(repo, withoutCodex, '1').code).toBe(0);
    const result = record(repo, withoutCodex, '0', 'fallback');
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('証跡を記録');
    expect(ledger(repo)).toEqual([expect.objectContaining({ rounds: ['1', '0(fallback)'] })]);
    expect((await readRounds({ cwd: repo.cwd })).at(-1)).toMatchObject({ reviewer: 'fallback' });
  });

  test('codex が使える（PATH にあり `codex login status` が成功する）なら、fallback のラウンドを記録しない', async () => {
    const repo = await fakeGitHubCheckout(root);
    expect(record(repo, withCodex, '1').code).toBe(0);
    const result = record(repo, withCodex, '0', 'fallback');
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('この環境では codex が使えます');
    expect(await readRounds({ cwd: repo.cwd })).toHaveLength(1);
    expect(ledger(repo)).toEqual([]);
  });

  test('codex と fallback を同時に渡すと記録しない', async () => {
    const repo = await fakeGitHubCheckout(root);
    const result = record(repo, withoutCodex, '0', 'codex', 'fallback');
    expect(result.code).toBe(1);
    expect(await readRounds({ cwd: repo.cwd })).toEqual([]);
  });

  test('クラウド用証跡のレビュアーには、codex 以外による最終ラウンドであることを残す', async () => {
    const repo = await fakeGitHubCheckout(root);
    const report = join(repo.cwd, '.git', 'final-review.txt');
    await writeFile(report, 'no findings\n');
    expect(record(repo, withoutCodex, '1').code).toBe(0);
    const result = record(
      repo,
      withoutCodex,
      '0',
      'fallback',
      '--base',
      'origin/main',
      '--evidence',
      report,
    );
    expect(result.code).toBe(0);
    expect(await readReviewEvidence({ cwd: repo.cwd })).toMatchObject({
      reviewer: 'self-declared fallback reviewer (codex unavailable)',
    });
  });
});

describe('record-pr-review.ts の通常レビュー', () => {
  test('未対応の外部指摘が無ければ、通常レビューの 0 件のラウンドで収束する', async () => {
    const repo = await fakeGitHubCheckout(root);
    expect(record(repo, withCodex, '1').code).toBe(0);
    const result = record(repo, withCodex, '0');
    expect(result.stdout).toContain('証跡を記録');
    expect(result.stdout).not.toContain('外部指摘への対応としては未収束');
  });

  test('未対応の外部指摘が残っていれば、最後のラウンドのレビュアーが足りないことを伝える', async () => {
    const repo = await fakeGitHubCheckout(root);
    expect(record(repo, withCodex, '1').code).toBe(0);
    const history = (reviewedCommentCount: number) =>
      JSON.stringify({
        pr: 42,
        heads: ['a'],
        seenComments: ['comment:1'],
        consultation: { kind: 'none' },
        roundsAtLastFeedback: 0,
        reviewedCommentCount,
      });
    const historyFile = await externalReviewFile({ cwd: repo.cwd });
    await writeFile(historyFile, history(0));
    expect(record(repo, withCodex, '0').stdout).toContain('外部指摘への対応としては未収束');
    expect(record(repo, withCodex, '0', 'codex').stdout).not.toContain(
      '外部指摘への対応としては未収束',
    );
    await writeFile(historyFile, history(1));
    expect(record(repo, withCodex, '0').stdout).not.toContain('外部指摘への対応としては未収束');
  });
});
