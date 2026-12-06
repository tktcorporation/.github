import { describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const here = import.meta.dir;

/** project/<dir>/ に子フックを置いたプロジェクトで、ガードを 1 回走らせて標準出力を返す。 */
async function runGuard(guard: string, directory: string, children: Record<string, string>) {
  const project = await mkdtemp(join(tmpdir(), 'project-post-hooks-'));
  try {
    const dir = join(project, '.claude/hooks/project', directory);
    await mkdir(dir, { recursive: true });
    for (const [name, body] of Object.entries(children)) await writeFile(join(dir, name), body);
    const child = Bun.spawn(['bun', join(here, guard)], {
      cwd: project,
      env: { ...process.env, CLAUDE_PROJECT_DIR: project },
      stdin: new Blob(['{}']),
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const out = await new Response(child.stdout).text();
    await child.exited;
    return out.trim();
  } finally {
    await rm(project, { recursive: true, force: true });
  }
}

const note = (text: string) =>
  `console.log(JSON.stringify({ hookSpecificOutput: { additionalContext: ${JSON.stringify(text)} } }));`;

describe('runProjectPostHooks', () => {
  test('post-edit の子フックの additionalContext を 1 個の JSON にまとめる', async () => {
    const out = await runGuard('post-edit-guard.ts', 'post-edit', {
      'a.ts': note('first'),
      'b.ts': note('second'),
      'c.ts': 'console.log("not json");',
    });
    const parsed = JSON.parse(out);
    expect(parsed.hookSpecificOutput.hookEventName).toBe('PostToolUse');
    expect(parsed.hookSpecificOutput.additionalContext.split('\n\n').sort()).toEqual([
      'first',
      'second',
    ]);
  });

  test('フックのそばに置いたテストは実行しない', async () => {
    const out = await runGuard('post-bash-guard.ts', 'post-bash', {
      'a.test.ts': note('from test'),
    });
    expect(out).toBe('');
  });
});
