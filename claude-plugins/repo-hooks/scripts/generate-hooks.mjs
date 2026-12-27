#!/usr/bin/env node
// hooks/hooks.json を、このリポジトリの .claude/settings.json の hooks から作る。
//
// .claude/settings.json の hooks は ziku で各リポジトリへ配る hook そのもの（.claude/hooks/manifest.json から
// scripts/generate-agent-adapters.ts が作る）。プラグインは同じイベント・matcher・フィールドで hook を並べ、
// command だけを run-repo-hook.mjs 経由にする。実行の規則は Claude Code がプラグインの hook として処理する。
//
// 使い方:
//   node claude-plugins/repo-hooks/scripts/generate-hooks.mjs          書き出す
//   node claude-plugins/repo-hooks/scripts/generate-hooks.mjs --check  ずれていれば失敗する（CI）

import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const pluginRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = resolve(pluginRoot, '../..');
const SETTINGS = join(repoRoot, '.claude/settings.json');
const OUTPUT = join(pluginRoot, 'hooks/hooks.json');

/** そのまま写すフィールド。ほかのフィールドは扱いを決めていないので、生成を止めて気付けるようにする。 */
const COPIED = ['statusMessage', 'onFailure', 'timeout', 'async', 'asyncRewake', 'if'];

function matcherPattern(matcher, index) {
  try {
    return new RegExp(matcher);
  } catch (error) {
    throw new Error(
      `hooks.PreToolUse[${index}].matcher is not a valid regular expression: ${error.message}`,
    );
  }
}

// ファイルのツールの if のパスは、相対なら作業ディレクトリ、「/」1 つで始まれば設定ファイルの置き場所が基準になる
// （hooks の文書・権限の規則の書式）。クラウドのスレッドではリポジトリが作業ディレクトリの下にあるとは限らず、
// 生成した hook はプラグインの中にあるので、どの書き方でもリポジトリのファイルに当たる保証が無い。ファイルの
// ツールの if は扱わず、パスの判定は command の中で行う。
function ifWorksOutsideRepo(rule) {
  return !/^(?:Read|Edit|Write|MultiEdit|NotebookEdit|Glob|Grep)\(/.test(rule.trim());
}

export function buildPluginHooks(settingsHooks) {
  const hooks = {};
  for (const [event, groups] of Object.entries(settingsHooks ?? {})) {
    if (!Array.isArray(groups)) throw new Error(`hooks.${event} must be an array`);
    hooks[event] = groups.map((group, index) => {
      const where = `hooks.${event}[${index}]`;
      if (!group || typeof group !== 'object' || Array.isArray(group))
        throw new Error(`${where} must be an object`);
      if (!Array.isArray(group.hooks)) throw new Error(`${where}.hooks must be an array`);
      const unknownGroupKeys = Object.keys(group).filter(
        (key) => !['matcher', 'hooks'].includes(key),
      );
      if (unknownGroupKeys.length > 0)
        throw new Error(`${where}: unsupported keys ${unknownGroupKeys.join(', ')}`);
      const matcher = group.matcher ?? '';
      return {
        ...('matcher' in group ? { matcher } : {}),
        hooks: group.hooks.map((hook, hookIndex) => {
          const at = `${where}.hooks[${hookIndex}]`;
          if (!hook || typeof hook !== 'object') throw new Error(`${at} must be an object`);
          if (hook.type !== 'command')
            throw new Error(`${at}: only command hooks are supported, got ${hook.type}`);
          if (typeof hook.command !== 'string' || hook.command === '')
            throw new Error(`${at}: command is required`);
          // 実行形式の args では Claude Code が ${CLAUDE_PROJECT_DIR} などをセッションの値へ置き換えてしまい、
          // リポジトリの中で動かすときの値と食い違う。$CLAUDE_PROJECT_DIR（波括弧なし）なら sh が展開する。
          // 置き換えられる名前の一覧は文書に頼れないので、波括弧の置き換えは名前によらず止める。
          if (
            [hook.command, matcher, hook.if].some(
              (value) => typeof value === 'string' && value.includes('${'),
            )
          ) {
            throw new Error(
              `${at}: write $VARIABLE without braces; braced placeholders may be replaced before the hook reaches the repository`,
            );
          }
          if (typeof hook.if === 'string' && !ifWorksOutsideRepo(hook.if)) {
            throw new Error(
              `${at}: if "${hook.if}" has a file-tool path condition, which cannot be relied on to match repository files from a plugin hook; check the path inside the command instead`,
            );
          }
          const unknown = Object.keys(hook).filter(
            (key) => !['type', 'command', ...COPIED].includes(key),
          );
          if (unknown.length > 0) throw new Error(`${at}: unsupported keys ${unknown.join(', ')}`);
          const entry = {
            type: 'command',
            command: 'node',
            args: [
              '${CLAUDE_PLUGIN_ROOT}/scripts/run-repo-hook.mjs',
              matcher,
              hook.onFailure ?? '',
              hook.if ?? '',
              hook.command,
            ],
          };
          for (const key of COPIED) if (key in hook) entry[key] = hook[key];
          return entry;
        }),
      };
    });
  }
  // リポジトリの外で git・gh や GitHub のツールを使うときの知らせ。Bash と、配布元が PreToolUse で見る MCP のツールに付ける。
  // MCP のツールを見る matcher のうち、Bash に当たらないものだけに付ける（Bash に当たると知らせが二重になる）。
  const mcpMatchers = (settingsHooks?.PreToolUse ?? [])
    .map((group) => group.matcher)
    .filter(
      (matcher, index) =>
        typeof matcher === 'string' &&
        matcher.includes('mcp__') &&
        !matcherPattern(matcher, index).test('Bash'),
    );
  const notice = {
    type: 'command',
    command: 'node',
    args: ['${CLAUDE_PLUGIN_ROOT}/scripts/outside-repo-notice.mjs'],
  };
  hooks.PreToolUse = [
    ...(hooks.PreToolUse ?? []),
    ...['Bash', ...new Set(mcpMatchers)].map((matcher) => ({ matcher, hooks: [notice] })),
  ];
  return {
    description:
      'Generated by scripts/generate-hooks.mjs from .claude/settings.json. Do not edit by hand. Runs each repository hook inside the repository that declares it.',
    hooks,
  };
}

function main() {
  const settings = JSON.parse(readFileSync(SETTINGS, 'utf8'));
  const next = `${JSON.stringify(buildPluginHooks(settings.hooks), null, 2)}\n`;
  const previous = existsSync(OUTPUT) ? readFileSync(OUTPUT, 'utf8') : null;
  if (process.argv.includes('--check')) {
    if (previous !== next) {
      console.error(
        'claude-plugins/repo-hooks/hooks/hooks.json is out of date. Run `node claude-plugins/repo-hooks/scripts/generate-hooks.mjs`.',
      );
      process.exit(1);
    }
    console.log('claude-plugins/repo-hooks/hooks/hooks.json is up to date');
    return;
  }
  if (previous !== next) writeFileSync(OUTPUT, next);
  console.log(
    previous === next ? 'hooks.json unchanged' : 'wrote claude-plugins/repo-hooks/hooks/hooks.json',
  );
}

// symlink 越しに起動されても main を動かす（動かないと --check が何もせずに成功する）。
const isEntry = (() => {
  try {
    return (
      Boolean(process.argv[1]) &&
      realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
})();
if (isEntry) main();
