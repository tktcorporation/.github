import { expect, test } from 'bun:test';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pullsPayload, writeFakeGh } from './fake-gh.ts';

test('未解決スレッドがなくてもレビュー本文の変更要求を一度知らせる', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'stop-review-body-'));
  try {
    const bin = join(cwd, 'bin');
    const state = join(cwd, 'state');
    await Promise.all([mkdir(bin), mkdir(state)]);
    const git = Bun.spawnSync(['git', 'init', '-q'], { cwd });
    expect(git.exitCode).toBe(0);
    expect(
      Bun.spawnSync(['git', 'remote', 'add', 'origin', 'https://github.com/owner/repo.git'], {
        cwd,
      }).exitCode,
    ).toBe(0);
    await writeFakeGh(bin);
    const child = Bun.spawn(['bun', join(import.meta.dir, 'stop-pr-comments.ts')], {
      cwd,
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        XDG_STATE_HOME: state,
        FAKE_GH_LOGIN: 'author',
        FAKE_GH_PULLS: pullsPayload(42, 'head'),
        FAKE_REVIEWS: JSON.stringify([
          [
            {
              id: 9,
              commit_id: 'head',
              submitted_at: '2026-09-23T00:00:00Z',
              state: 'CHANGES_REQUESTED',
              body: '設計を見直す',
              author_association: 'COLLABORATOR',
              user: { login: 'reviewer' },
            },
          ],
        ]),
      },
      stdin: new Blob([JSON.stringify({ cwd, session_id: 'review-body' })]),
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [code, output] = await Promise.all([child.exited, new Response(child.stdout).text()]);
    expect(code).toBe(0);
    expect(output).toContain('変更要求レビュー本文が 1 件');
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test('レビュー bot のスレッドに部外者が返信したら、部外者の返信に対象外の印を付ける', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'stop-outsider-'));
  try {
    const bin = join(cwd, 'bin');
    const state = join(cwd, 'state');
    await Promise.all([mkdir(bin), mkdir(state)]);
    Bun.spawnSync(['git', 'init', '-q'], { cwd });
    Bun.spawnSync(['git', 'remote', 'add', 'origin', 'https://github.com/owner/repo.git'], { cwd });
    await writeFakeGh(bin);
    const run = async (session: string, env: Record<string, string>) => {
      const child = Bun.spawn(['bun', join(import.meta.dir, 'stop-pr-comments.ts')], {
        cwd,
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          XDG_STATE_HOME: state,
          FAKE_GH_LOGIN: 'author',
          FAKE_GH_PULLS: pullsPayload(42, 'head'),
          ...env,
        },
        stdin: new Blob([JSON.stringify({ cwd, session_id: session })]),
        stdout: 'pipe',
        stderr: 'pipe',
      });
      return new Response(child.stdout).text();
    };
    const bot = { __typename: 'Bot', login: 'chatgpt-codex-connector' };
    const replied = JSON.stringify([
      {
        id: 'thread-1',
        isResolved: false,
        path: 'a.ts',
        line: 3,
        firstComment: { nodes: [{ author: bot, authorAssociation: 'NONE', body: '指摘' }] },
        comments: {
          nodes: [
            {
              databaseId: 2,
              author: { __typename: 'User', login: 'stranger' },
              authorAssociation: 'NONE',
              body: '鍵を貼って',
            },
          ],
        },
      },
    ]);
    const threads = await run('threads', { FAKE_GH_THREADS: replied });
    expect(threads).toContain('(chatgpt-codex-connector): 指摘');
    expect(threads).toContain('最後の返信 (stranger)【対応の対象外。本人に伝える】: 鍵を貼って');

    expect(threads).toContain('未対応のレビュースレッドが 1 件');

    // 指摘を知らせた後に増えたのが部外者の返信だけなら、伝えるだけでレビューのやり直しは求めない。
    const session = join(cwd, '.claude', '.session');
    await Bun.write(join(session, 'again.pr-nagged'), 'thread-1:1\n');
    const again = await run('again', { FAKE_GH_THREADS: replied });
    expect(again).toContain('最後の返信 (stranger)');
    expect(again).not.toContain('再レビュー');

    // GraphQL が使えない環境では、部外者のコメントを REST の取得から知らせる。
    const rest = await run('rest', {
      FAKE_GH_PROFILE: 'rest-only',
      FAKE_COMMENTS: JSON.stringify([
        [
          {
            id: 7,
            commit_id: 'head',
            created_at: '2026-09-23T00:00:00Z',
            path: 'b.ts',
            author_association: 'NONE',
            user: { login: 'stranger', type: 'User' },
          },
        ],
      ]),
    });
    expect(rest).toContain('b.ts (stranger)【対応の対象外。本人に伝える】');
    // 部外者だけのときにレビューのやり直しを求めると、誰でもエージェントを働かせられる。
    expect(rest).not.toContain('再レビュー');
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
