# repo-hooks

リポジトリの `.claude/settings.json` に書いた hooks を、それを読まないセッションで代わりに実行する Claude Code プラグイン。

このリポジトリ（tktcorporation/.github）は ziku で各リポジトリへ配る `.claude/` の設定の正本で、repo-hooks が実行するのはその配られた hooks になる。
プラグインはリポジトリごとに置くものではなくアカウントで 1 回有効にするものなので、ziku の配布対象（`.ziku/ziku.jsonc` の `include`）には入れず、
このリポジトリ自体をマーケットプレイス（`.claude-plugin/marketplace.json`）にしている。

## 仕組み

Claude Code はセッションを始めたディレクトリの設定だけを読む。claude.ai のプロジェクトのスレッドは
リポジトリの外（`/home/user`）で始まるので、リポジトリの hooks が一度も動かない。プラグインの hooks は
クラウドのセッションにも同期されて動くため、`repo-hooks` が各イベントで対象のリポジトリを探し、その
リポジトリの hooks を同じ入力で実行する。

`hooks/hooks.json` は各イベントに 9 つの「枠」を置く。普通の枠が 6 つ、`onFailure: "block"` を付けた枠が 2 つ、
残りを受け持つ枠が 1 つ。Claude Code は 9 つを並べて同時に起動し、各枠は同じ入力から同じ割り当てを計算して、
自分の番に当たるリポジトリの hook を 1 つだけ動かす。枠は子の stdout・stderr・終了コードをそのまま Claude Code に
返すので、複数の hook の結果のまとめ方、出力の検査、`onFailure: "block"` の扱い、出力を握ったまま残った
プロセスの扱いは、Claude Code 自身がリポジトリの hooks を読んだときと同じになる。

- 普通の枠は、`onFailure: "block"` を持たない同期の hook を設定の順に 1 つずつ受け持つ。
- `onFailure: "block"` の枠は、`onFailure: "block"` を持つ hook を受け持つ。枠自身にも `onFailure: "block"` が
  付いているので、子の失敗（0・2 以外の exit、timeout、壊れた JSON）は Claude Code が止める。
- 残りの枠は、`async`・`asyncRewake` の hook を起動し、飛ばした hook・読めない設定・動かさなかった理由を
  `systemMessage` で知らせる（同じ知らせは同じセッションで 1 回だけ）。枠より多くの hook が 1 つのイベントに
  当たったときは、溢れた分を知らせ、PreToolUse と PermissionRequest では止める。
- Bash の matcher だけで Monitor のコマンドに当たった hook は、Claude Code と同じく Bash の呼び出しとして
  入力を受け取り、その許可と `updatedInput` は使わない（枠が出力から除く）。
- 子の hook は、リポジトリを `CLAUDE_PROJECT_DIR` にし、`cwd`（リポジトリの外ならリポジトリ）を作業ディレクトリに
  して実行する。timeout は hook ごとの値（570 秒が上限。枠の 600 秒より先に切るため）で子を孫プロセスごと止め、
  失敗として返す。枠が止められたときも、子を孫プロセスごと止める。
- 何を動かしたかは `${CLAUDE_PLUGIN_DATA}/bridge.log` に 1 行ずつ残る（発火の確認用）。

### 対象のリポジトリ

- ツールが触るファイル、Bash の先頭の `cd` と `git -C` の行き先（相対パス・`~`・`$HOME` も解決する）、`cwd` の順に
  探し、最初に当たった、設定を持ち下の owner に当たる git リポジトリにする。サブモジュールがそうでなければ、親へ
  たどってそうなるリポジトリにする（設定を持つサードパーティのサブモジュールでは親の hooks が動く）。設定の無い
  リポジトリや許可していないリポジトリを触っても、`cwd` のリポジトリの hooks が動く（Claude Code もセッションを
  始めたディレクトリの設定で動く）。Bash では先頭の環境変数の代入・`env`・`timeout` などのラッパー・括弧を
  読み飛ばすが、`;`・`&&` の後ろの `cd`・`git -C` は見ないので、無害な `git -C` を前に付けても対象は変わらない。
  どれにも当たらなければ、`cwd` の直下で `.claude/settings.json`（か `settings.local.json`）を持ち、下の owner に
  当たるリポジトリがちょうど 1 つならそれにする。それでも決まらなければ、コマンドの途中の `cd`・`git -C` の
  行き先も見る。
- 実行するのは、`origin` が `github.com/tktcorporation/` か、クラウド環境の git の中継（`localhost` の
  `/git/tktcorporation/`）のリポジトリだけ（owner は `REPO_HOOKS_BRIDGE_OWNERS` で変えられる）。
- hooks はチェックアウト中の作業ツリーの設定から読む。フォークからの PR のブランチの hooks を誰の確認も無く
  動かさないよう、origin のブランチに無いコミットのうち、origin 以外から取り込んだものが HEAD にあれば動かさず
  知らせる。origin 以外の ref（`refs/remotes/<origin 以外>/*`・`refs/pull/*`）と `FETCH_HEAD` に載っている
  コミット、`refs/pull/*` か origin 以外のリモートを追うブランチがこれに当たる。手元で作って未 push のコミットは
  動かす（push 前の検査を止めないため）。
- セッションをそのリポジトリ（かその worktree の本体）で始めたときは、Claude Code 自身が hooks を
  動かすので何もしない。

## 中継するイベントと限界

中継するイベントは `hooks/hooks.json` にあるもの（SessionStart、UserPromptSubmit、PreToolUse、
PermissionRequest、PermissionDenied、PostToolUse、PostToolUseFailure、PostToolBatch、Notification、
SubagentStart、SubagentStop、Stop、StopFailure、PreCompact、PostCompact）。次は中継しない、または Claude Code が
リポジトリの hooks を直接読んだときと違う。

- SessionEnd（hooks 全体で 1.5 秒の持ち時間しかない）、WorktreeCreate・WorktreeRemove（git の既定の
  動作を置き換えてしまう）、FileChanged（matcher が監視するファイルを決める）など、上の一覧に無いイベント。
- `command` 以外の型の hook。ツールのイベントで `if` を持つ hook も、権限ルールの書式を評価しないため飛ばして
  知らせる（ほかのイベントでは Claude Code と同じく、`if` を持つ hook を実行しない）。
- `async` の hook は起動するだけで、出力（`additionalContext`・`systemMessage`）は Claude に届かない。
  `asyncRewake` も `async` と同じに扱い、終わっても Claude を起こさない。
- 1 つのイベントに当たる hook が枠（普通 6・`onFailure: "block"` 2）より多いと、溢れた分は動かない。
- エラーの表示は、リポジトリの hook の名前ではなく枠（`bridge.mjs plain 0` など）の名前になる。
- 割り当ての計算そのもの（設定の読み込みなど）が例外で落ちたときは、どの枠も hook を動かさずに通し、残りの枠が
  知らせる（中継の不具合で全ツールを止めないため）。
- 取り込んだコミットの見分けは手元の git の記録による。取り込んだ後に `FETCH_HEAD` が上書きされた、パッチを
  当てた、作業ツリーに直接書いた、などの場合は見分けられない。
- 対象のリポジトリはツールの入力のパスか `cwd` で決めるので、パスを持たないツール（MCP など）の hook は、
  `cwd` の直下に許可した owner のリポジトリが 2 つ以上あると動かない。
- `/cd` でリポジトリへ移ったセッションでは、Claude Code 自身もリポジトリの hooks を読むので二重に動きうる。
- 1 回のイベントごとに 9 つの node のプロセスが起動する。

## 有効にする手順

アカウントごとに 1 回行う。 claude.ai の **Customize → Plugins → Add → Add marketplace** で
`tktcorporation/.github` を追加し、`repo-hooks` を有効にする。新しく始めたセッションから効く。
手元の Claude Code では次の 2 行で入る。

```text
/plugin marketplace add tktcorporation/.github
/plugin install repo-hooks@tktcorporation
```
