/**
 * PostToolUse の後に、このリポジトリ専用のフック（.claude/hooks/project/<dir>/*.{ts,sh}）を全部走らせ、
 * 返ってきた additionalContext を 1 個の JSON にまとめて出す。post-bash-guard.ts と post-edit-guard.ts が使う。
 *
 * PostToolUse は実行後の通知専用（block できない）なので、pre-bash-guard.ts のように最初の非ゼロ終了で
 * 打ち切らない。子が複数とも additionalContext を返すと JSON が連結されて壊れるため、ここで集約する。
 * 子の契約は「JSON を 1 個だけ標準出力に書くか、何も書かない」。それ以外の出力は無視する。
 */
import { Glob } from 'bun';
import { join } from 'node:path';
import { projectDirectory } from './hook-utils.ts';

export async function runProjectPostHooks(directory: string): Promise<void> {
  const text = await Bun.stdin.text();
  const root = await projectDirectory();
  const notes: string[] = [];
  for await (const path of new Glob(`.claude/hooks/project/${directory}/*.{ts,sh}`).scan({
    cwd: root,
  })) {
    // フックのそばに置くテストは実行しない
    if (/\.test\.ts$/u.test(path)) continue;
    const child = Bun.spawn([path.endsWith('.sh') ? 'bash' : 'bun', join(root, path)], {
      cwd: root,
      env: process.env,
      stdin: new Blob([text]),
      stdout: 'pipe',
      stderr: 'inherit',
    });
    const out = (await new Response(child.stdout).text()).trim();
    await child.exited;
    if (!out) continue;
    try {
      const context = JSON.parse(out)?.hookSpecificOutput?.additionalContext;
      if (typeof context === 'string' && context) notes.push(context);
    } catch {
      // 契約外の出力は無視する
    }
  }
  if (notes.length > 0)
    console.log(
      JSON.stringify({
        hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: notes.join('\n\n') },
      }),
    );
}
