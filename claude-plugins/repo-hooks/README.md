# repo-hooks

リポジトリの `.claude/settings.json` に書いた hooks を、それを読まないセッションで代わりに実行する Claude Code プラグイン。

このリポジトリ（tktcorporation/.github）は ziku で各リポジトリへ配る `.claude/` の設定の正本で、repo-hooks が実行するのはその配られた hooks になる。
プラグインはリポジトリごとに置くものではなくアカウントで 1 回有効にするものなので、ziku の配布対象（`.ziku/ziku.jsonc` の `include`）には入れず、
このリポジトリ自体をマーケットプレイス（`.claude-plugin/marketplace.json`）にしている。

## 仕組み

Claude Code はセッションを始めたディレクトリの設定だけを読む。claude.ai のプロジェクトのスレッドは
リポジトリの外（`/home/user`）で始まるので、リポジトリの hooks が一度も動かない。プラグインの hooks は
クラウドのセッションにも同期されて動くため、`repo-hooks` が各イベントで対象のリポジトリを探し、その
リポジトリの hooks を同じ入力で実行して結果をまとめて返す。

- 対象のリポジトリ: ツールが触るファイル、Bash の先頭の `cd` と `git -C` の行き先（相対パス・`~`・`$HOME` も
  解決する）、`cwd` の順に探し、最初に当たった、設定を持ち下の owner に当たる git リポジトリにする。サブモジュールが
  そうでなければ、親へたどってそうなるリポジトリにする（設定を持つサードパーティのサブモジュールでは親の hooks が
  動く）。設定の無いリポジトリや許可していないリポジトリを触っても、`cwd` のリポジトリの hooks が動く（Claude Code も
  セッションを始めたディレクトリの設定で動く）。Bash では先頭の環境変数の代入・`env`・`timeout` などのラッパー・
  括弧を読み飛ばすが、`;`・`&&` の後ろの `cd`・`git -C` は見ないので、無害な `git -C` を前に付けても対象は
  変わらない。どれにも当たらなければ、`cwd` の直下で `.claude/settings.json`
  （か `settings.local.json`）を持ち、下の owner に当たるリポジトリがちょうど 1 つならそれにする。それでも
  決まらなければ、コマンドの途中の `cd`・`git -C` の行き先も見る。
- 実行するのは、`origin` が `github.com/tktcorporation/` か、クラウド環境の git の中継（`localhost` の
  `/git/tktcorporation/`）のリポジトリだけ（owner は `REPO_HOOKS_BRIDGE_OWNERS` で変えられる）。
  hooks はチェックアウト中の作業ツリーの設定から読むので、そのリポジトリの別ブランチを checkout すると、
  そのブランチの hooks が動く。
- セッションをそのリポジトリ（かその worktree の本体）で始めたときは、Claude Code 自身が hooks を
  動かすので何もしない。
- 子の hook は、リポジトリを `CLAUDE_PROJECT_DIR` にし、`cwd`（リポジトリの外ならリポジトリ）を作業ディレクトリに
  して実行する。既知の項目の型が合わない JSON や別のイベントの `hookSpecificOutput` は、Claude Code と同じく出力を
  丸ごと捨てて失敗として扱う（`hookEventName` の無い `hookSpecificOutput` も同じ）。出力を握ったままの孫プロセスを
  残した hook は、終わってから 10 秒待って打ち切る。PreToolUse（と PermissionRequest）で何かを出力していれば、
  Claude Code と同じく出力を信用せず止め、ほかのイベントでは読めた分を使って知らせる（Claude Code の扱いは未確認）。
  止める結果（exit 2、`onFailure: "block"` の hook の失敗）は、イベントごとに Claude Code と同じ効き目の形で返す。
  PreToolUse は deny、PermissionRequest は拒否、UserPromptSubmit・Stop・PostToolUse などは
  `decision: "block"`、それ以外は exit 2。Claude Code と同じく、Stop・SubagentStop では `onFailure` を無視し、
  PermissionRequest・Notification などでは exit 2 を判断として扱わない。
- 権限の判断は deny > defer > ask > allow の強い方を返す。複数の hook が同じ項目に食い違う値
  を返したときは、どれも使わずに知らせる。ただし入力・出力の差し替え（`updatedInput`・`updatedToolOutput`・
  `updatedMCPToolOutput`）は、Claude Code と同じく 1 つ（設定の順で最後のもの）を使い、入力の差し替えが
  食い違ったときは許可を確認にする。`classifierContext` は連結して 2,000 文字で切り、`terminalSequence` は
  すべて出す。
- 子の timeout は 570 秒を上限にする（プラグイン側の 600 秒より先に切るため）。中継が止められたときは、
  子を孫プロセスごと止める。
- 判断は `${CLAUDE_PLUGIN_DATA}/bridge.log` に 1 行ずつ残る（発火の確認用）。

## 中継するイベントと限界

中継するイベントは `hooks/hooks.json` にあるもの（SessionStart、UserPromptSubmit、PreToolUse、
PermissionRequest、PermissionDenied、PostToolUse、PostToolUseFailure、PostToolBatch、Notification、
SubagentStart、SubagentStop、Stop、StopFailure、PreCompact、PostCompact）。次は中継しない。

- SessionEnd（hooks 全体で 1.5 秒の持ち時間しかない）、WorktreeCreate・WorktreeRemove（git の既定の
  動作を置き換えてしまう）、FileChanged（matcher が監視するファイルを決める）など、上の一覧に無いイベント。
- `command` 以外の型の hook。ツールのイベントで `if` を持つ hook も、権限ルールの書式を評価しないため飛ばして
  知らせる（ほかのイベントでは Claude Code と同じく、`if` を持つ hook を実行しない）。
- `async` の hook は起動するだけで、出力（`additionalContext`・`systemMessage`）は Claude に届かない。
  `asyncRewake` も `async` と同じに扱い、終わっても Claude を起こさない。
- 複数の hook の `additionalContext`・`systemMessage` は 1 つにつないで返すので、Claude Code の 1 hook あたりの
  上限（10,000 文字）を合計で超えると、先頭だけが渡る。
- 対象のリポジトリはツールの入力のパスか `cwd` で決めるので、パスを持たないツール（MCP など）の hook は、
  `cwd` の直下に許可した owner のリポジトリが 2 つ以上あると動かない。
- `/cd` でリポジトリへ移ったセッションでは、Claude Code 自身もリポジトリの hooks を読むので二重に動きうる。

## 有効にする手順

アカウントごとに 1 回行う。 claude.ai の **Customize → Plugins → Add → Add marketplace** で
`tktcorporation/.github` を追加し、`repo-hooks` を有効にする。新しく始めたセッションから効く。
手元の Claude Code では次の 2 行で入る。

```text
/plugin marketplace add tktcorporation/.github
/plugin install repo-hooks@tktcorporation
```
