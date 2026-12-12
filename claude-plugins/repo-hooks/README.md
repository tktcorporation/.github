# repo-hooks

ziku で配るリポジトリの hooks を、リポジトリの `.claude/settings.json` を読まないセッションでも、そのリポジトリの中で動かす Claude Code プラグイン。

このリポジトリ（tktcorporation/.github）は ziku で各リポジトリへ配る `.claude/` の設定の正本になる。
プラグインはリポジトリごとに置くものではなくアカウントで 1 回有効にするものなので、ziku の配布対象（`.ziku/ziku.jsonc` の `include`）には入れず、
このリポジトリ自体をマーケットプレイス（`.claude-plugin/marketplace.json`）にしている。

## 仕組み

Claude Code はセッションを始めたディレクトリの設定だけを読む。claude.ai のプロジェクトのクラウドのスレッドはリポジトリの外で始まり、
リポジトリの `.claude/settings.json` の hooks・権限・環境変数を適用しない（Claude Code の settings の文書の「Settings in cloud sessions」）。
プラグインの hooks はクラウドのセッションでも動くので、配る hooks と同じものをプラグインの hooks として持たせる。

- `hooks/hooks.json` は、このリポジトリの `.claude/settings.json` の hooks から `scripts/generate-hooks.mjs` が生成する。手で編集しない。
  イベント・matcher・`if`・`onFailure`・`timeout`・`async`・`asyncRewake`・`statusMessage` はそのまま写し、command だけを
  `node ${CLAUDE_PLUGIN_ROOT}/scripts/run-repo-hook.mjs <matcher> <onFailure> <if> <元の command>` に置き換える。
  matcher の判定、結果のまとめ方、`onFailure: "block"` の扱いは、Claude Code 自身がプラグインの hook として処理する。
- `scripts/run-repo-hook.mjs` は、入力から対象のリポジトリを決め、**そのリポジトリ自身の設定が同じイベント・matcher・command・
  `onFailure`・`if` の hook を持つときだけ**、リポジトリを `CLAUDE_PROJECT_DIR` にして `sh -c <command>` で実行する。stdin をそのまま渡し、stdout・stderr・終了コードを
  そのまま返す。作業ディレクトリは入力の `cwd`（リポジトリの外ならリポジトリの最上位）にする。
  - 配布がまだ届いていないリポジトリや、hook を外したり条件を変えたりしたリポジトリでは何もしない。動くのは、配布元とリポジトリの
    両方に同じ形である hook だけになる（matcher の省略・空文字・`*` は同じものとして比べる）。
  - 止められたら（SIGTERM・SIGINT・SIGHUP）、子を孫プロセスごと止める。子が終われば、孫プロセスが残っていてもすぐ終える。
  - 何をしたかを `${CLAUDE_PLUGIN_DATA}/run-repo-hook.log` に 1 行ずつ残す（発火の確認用）。
- このリポジトリの CI は、`hooks/hooks.json` が `.claude/settings.json` から生成したものと一致することを確かめる（`generate-hooks.mjs --check`）。

### 対象のリポジトリ

- 対象は、設定（`.claude/settings.json` か `settings.local.json`）を持ち、下の owner に当たる git リポジトリ。サブモジュールがそうでなければ、
  親へたどってそうなるリポジトリにする。
- `cwd` がそうしたリポジトリの中なら、ほかのリポジトリを触る呼び出しでもそのリポジトリにする（Claude Code もセッションのディレクトリの
  設定で動く）。
- `cwd` がリポジトリの外なら、ツールが触るファイルと、Bash のコマンドの中の `cd`・`git -C` の行き先から集める。どれにも当たらなければ、
  `cwd` の直下のそうしたリポジトリを候補にし、ツールの入力が GitHub のリポジトリ（`owner` と `repo`、`repository_full_name`）を名指しすれば
  origin がそれに当たるものに絞る。
  - 同じ hook を持つ候補が 2 つ以上残れば、どれか 1 つで動かすと残りの検査が外れるので動かさない（下の「動かせなかったとき」）。
- 実行するのは、`origin` が `github.com/tktcorporation/` か、クラウド環境の git の中継（`localhost` の `/git/tktcorporation/`）のリポジトリだけ
  （owner は `REPO_HOOKS_OWNERS` で変えられる）。
- 実行する command は配布元の設定に書いたものなので、リポジトリの設定から任意のコマンドが実行されることはない。ただし command が呼ぶ
  スクリプトはチェックアウト中の作業ツリーのものなので、フォークからの PR のブランチのスクリプトを誰の確認も無く動かさないよう、
  origin のブランチに無いコミットのうち、ほかから取り込んだものが HEAD にあれば動かさない。
  - origin のブランチとは、origin と同じ GitHub リポジトリを指すリモートの名前の下の `refs/remotes/<リモート>/*` と、`FETCH_HEAD` のうち
    そのリポジトリのブランチ・タグの行。それ以外の `refs/remotes/*`・`refs/pull/*`、`refs/heads/` 以外から写した ref、`refs/pull/*` や
    別のリポジトリを追うブランチに載るコミットは信頼しない。手元で作って未 push のコミットは動かす。
- セッションをそのリポジトリ（かその worktree の本体）で始め、Claude Code 自身が hooks を読んでいるときは何もしない。

### 動かせなかったとき

設定を読めない、対象のリポジトリが 1 つに決まらない、信頼しないコミットがある、のどれかで動かせなかったときは、
配布元の hook が `onFailure: "block"` なら失敗（exit 1）として返す。止めるかどうかは、Claude Code がその hook の `onFailure` に従って
イベントごとに決める（`Stop` や `async` の hook では止めない）。ほかの hook では `systemMessage` で知らせる（同じ理由の知らせは同じ
セッションで 1 回だけ）。

## 限界

- 動くのは、このリポジトリの `.claude/settings.json` にある hook だけ。リポジトリが独自に足した hook は動かない（配布元へ足す）。
- 生成するのは `command` 型の hook だけ。ほかの型や、写し方を決めていないキーを持つ hook があると生成を止める。次の場合も止める。
  - command に `${CLAUDE_PROJECT_DIR}` のような波括弧付きの置き換えがある。Claude Code がプラグインの hook の command と args の中で
    セッションの値へ置き換えてしまうため（プラグインの manifest の文書）。波括弧なしの `$CLAUDE_PROJECT_DIR` は sh がリポジトリの値で展開する。
  - ファイルのツールの `if` が `src/**` のような相対パスを持つ。`if` のパスはセッションの作業ディレクトリを基準に当たり（hooks の文書）、
    クラウドのスレッドはリポジトリの外で始まるため。`**/src/**` のように書く。
- 取り込んだコミットの見分けは手元の git の記録による。取り込んだ後に `FETCH_HEAD` が上書きされた、パッチを当てた、作業ツリーに
  直接書いた、などの場合は見分けられない。hooks は検査の早期の知らせで、守るべき規則の最終的な強制は CI の必須チェックで行う。
- ラッパーが SIGKILL で止められると、子とその下のプロセスは止められずに残る。
- hook 1 つごとに node のプロセスが 1 つ起動し、対象のリポジトリを判定し直す。その時間は写した `timeout` の中に入る。
- `/cd` でリポジトリへ移ったセッションでは、Claude Code 自身もリポジトリの hooks を読むので二重に動きうる。
- エラーの表示には `[plugin:repo-hooks]` が付く。

## 有効にする手順

アカウントごとに 1 回行う。claude.ai の **Customize → Plugins → Add → Add marketplace** で
`tktcorporation/.github` を追加し、`repo-hooks` を有効にする。新しく始めたセッションから効く。
`plugin.json` に `version` を置いていないので、更新はコミットで判定される（`version` を置くと、変えるまでその版に固定される）。
手元の Claude Code では次の 2 行で入る。

```text
/plugin marketplace add tktcorporation/.github
/plugin install repo-hooks@tktcorporation
```
