# repo-hooks

ziku で配るリポジトリの hooks を、リポジトリの `.claude/settings.json` を読まないセッションでも、そのリポジトリの中で動かす Claude Code プラグイン。

このリポジトリ（tktcorporation/.github）は ziku で配る `.claude/` の設定の正本になる。プラグインはアカウントで 1 回有効にするものなので、
ziku の配布対象（`.ziku/ziku.jsonc` の `include`）には入れず、このリポジトリ自体をマーケットプレイス（`.claude-plugin/marketplace.json`）にしている。

## 仕組み

claude.ai のプロジェクトのクラウドのスレッドはリポジトリの外で始まり、リポジトリの `.claude/settings.json` の hooks を適用しない
（Claude Code の settings の文書の「Settings in cloud sessions」）。プラグインの hooks はそこでも動くので、配る hooks と同じものを持たせる。

- `hooks/hooks.json` は、このリポジトリの `.claude/settings.json` の hooks から `scripts/generate-hooks.mjs` が生成する（手で編集しない。CI が一致を確かめる）。
  各 hook の command を `scripts/run-repo-hook.mjs` 経由に置き換え、`statusMessage`・`onFailure`・`timeout`・`async`・`asyncRewake`・`if` をそのまま写す。
- `scripts/run-repo-hook.mjs` は対象のリポジトリを決め、**そのリポジトリ自身の設定が同じ hook を持つときだけ**、リポジトリを
  `CLAUDE_PROJECT_DIR` にして実行し、出力と終了コードをそのまま返す。何をしたかは `${CLAUDE_PLUGIN_DATA}/run-repo-hook.log` に残る（発火の確認用）。
- 利用者と Claude へ出す文は `scripts/message.mjs` の `say` だけで作り、差し込む値は JSON の文字列として引用する（テストが静的に確かめる）。

## 対象のリポジトリ

- 対象は、設定（`.claude/settings.json` か `settings.local.json`）を持ち、`origin` の owner が `tktcorporation`（`REPO_HOOKS_OWNERS` で変えられる）の git リポジトリ。
- 入力の `cwd` のリポジトリが対象なら、それを使う。そうでなければ、ファイルのツールが触るパス（`file_path`・`notebook_path`・`path`）のリポジトリを使う。
  コマンドの文字列やリポジトリ名からは推し量らない。
- どのパスも、それを含む作業ツリーを git に尋ねて決め、たどり方は git に任せる。Claude Code 自身も 1 つのディレクトリの設定だけを読み、入れ子のリポジトリを
  探しに行かない（hooks の文書の `CLAUDE_PROJECT_DIR` と `/cd`）。
- 信頼はフォルダ単位で決め、ブランチやコミットの出どころでは判定し直さない。実行する command は配布元に書いたものだが、
  command が呼ぶスクリプトはチェックアウト中の作業ツリーのものになる。
- Claude Code 自身がフォルダの hooks を動かすセッションでは、何もしない（二重に動かさない）。
- `cwd` がリポジトリの外で、`cwd` の直下に対象のリポジトリがあるとき、Bash の git・gh や、配布元の PreToolUse の matcher のうち `mcp__` を含み Bash に当たらないものに当たる MCP のツールを使うと、
  `scripts/outside-repo-notice.mjs` がリポジトリへの `cd` を知らせる（止めはしない）。

## 動かせなかったとき

設定を読めない、またはこの hook を持つリポジトリ 2 つにまたがるときは、配布元の hook が `onFailure: "block"` なら失敗として返し、
ほかの hook は止めずにセッションで 1 回知らせる。

## 対象外と限界

hooks は検査の早期の知らせで、守るべき規則の最終的な強制はリポジトリの git の pre-push と CI の必須チェックで行う。次の場合は hooks を通らないか、hooks が守りにならない。

- サブモジュールやリポジトリの中の別のクローンの中では、親のリポジトリの hooks は動かない。`.git` の中や bare のリポジトリはリポジトリの外として扱う。
- `cwd` がリポジトリの外のときの Bash（git・gh を含む）、`Stop`、`UserPromptSubmit`、MCP のツール（PR を作る MCP のツールのゲートを含む）。
  知らせが出るのは上に書いた git・gh と MCP のツールだけで、それも止めはしない。MCP で作る PR は CI の必須チェックだけが止める。サブエージェントの Bash は呼び出しごとに作業ディレクトリへ戻るので、
  `cd <repo> && git push` と書いても外からの呼び出しになる。
- `timeout`・`async` はリポジトリの値と比べず、配布元の値で動く。
- 対象かどうかは手元の `origin` の URL と設定の有無で決めるので、`origin` を許可した owner に向けた `.git` と設定を持つフォルダ
  （展開したアーカイブなど）の中で作業すると、その中のスクリプトが動く。Claude Code の信頼の確認はこの判定を通らない。
- 対象のクローンで他人の fork のブランチを取り出すと（`gh pr checkout` も `origin` を変えないので同じ）、テストやビルドと同じく、hooks からもそのブランチのスクリプトが動く。
  command が作業ツリーではなく配布元のスクリプトを呼ぶようにしても、実行環境がブランチの設定（bun なら `bunfig.toml` や `.env`）を読むので、そのブランチのコードが動くことは防げない。
  他人の fork の PR は、`origin` をその fork に向けた別のクローンで扱う。fork の owner は許可していないので、このプラグインは hooks を中継しない。
  ただし手元の Claude Code でそのクローンからセッションを始めてフォルダを信頼すると、Claude Code 自身がそのクローンの hooks（fork のスクリプト）を動かす。
- git が答えられないとき（git が無い、`safe.directory` で拒まれる、設定が壊れているなど）は、そのパスをリポジトリの外として扱い、
  止める hook も含めて何もせず、知らせもしない。
- 動くのは配布元の `.claude/settings.json` にある `command` 型の hook だけ。生成できない hook（ほかの型、扱いを決めていないキー、`${...}` の置き換え、ファイルのツールの `if`、正規表現として読めない `mcp__` の matcher）があると生成を止める。
- Linux と macOS だけで動く。ラッパーが SIGKILL で止められると、子のプロセスは残る。
- クラウドのスレッドかどうかは、文書に無い環境変数 `CLAUDE_CODE_STARTER_READS_FOLDER_SETTINGS=0` で判定する。Claude Code の更新後はログで発火を確かめる。

細かい挙動（symlink、`..`、消えた `cwd`、作業ディレクトリの決め方など）は `scripts/*.test.mjs` が仕様になる。

## 有効にする手順

アカウントごとに 1 回行う。claude.ai の **Customize → Plugins → Add → Add marketplace** で `tktcorporation/.github` を追加し、
`repo-hooks` を有効にする。新しく始めたセッションから効く。`plugin.json` に `version` を置いていないので、更新はコミットで判定される。
手元の Claude Code では次の 2 行で入る。

```text
/plugin marketplace add tktcorporation/.github
/plugin install repo-hooks@tktcorporation
```
