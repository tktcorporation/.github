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
  `node ${CLAUDE_PLUGIN_ROOT}/scripts/run-repo-hook.mjs <matcher> <onFailure> <元の command>` に置き換える。
  matcher の判定、結果のまとめ方、`onFailure: "block"` の扱いは、Claude Code 自身がプラグインの hook として処理する。
- `scripts/run-repo-hook.mjs` は、入力から対象のリポジトリを決め、**そのリポジトリ自身の設定が同じイベント・matcher・command の hook を
  持つときだけ**、リポジトリを `CLAUDE_PROJECT_DIR` にして `sh -c <command>` で実行する。stdin をそのまま渡し、stdout・stderr・終了コードを
  そのまま返す。作業ディレクトリは入力の `cwd`（リポジトリの外ならリポジトリの最上位）にする。
  - 配布がまだ届いていないリポジトリや、hook を外したリポジトリでは何もしない。動くのは、配布元とリポジトリの両方にある hook だけになる。
  - 止められたら（SIGTERM・SIGINT・SIGHUP）、子を孫プロセスごと止める。
  - 何をしたかを `${CLAUDE_PLUGIN_DATA}/run-repo-hook.log` に 1 行ずつ残す（発火の確認用）。
- このリポジトリの CI は、`hooks/hooks.json` が `.claude/settings.json` から生成したものと一致することを確かめる（`generate-hooks.mjs --check`）。

### 対象のリポジトリ

- 対象は、設定（`.claude/settings.json` か `settings.local.json`）を持ち、下の owner に当たる git リポジトリ。サブモジュールがそうでなければ、
  親へたどってそうなるリポジトリにする。
- `cwd` がそうしたリポジトリの中なら、そのリポジトリにする。`cwd` がリポジトリの外なら、ツールが触るファイルと、Bash のコマンドの中の
  `cd`・`git -C` の行き先から集める。どれにも当たらなければ、`cwd` の直下にそうしたリポジトリがちょうど 1 つならそれにする。
- 同じ hook を持つリポジトリを 2 つ以上触る呼び出しは、どれか 1 つで動かすと残りの検査が外れるので動かさない。
- 実行するのは、`origin` が `github.com/tktcorporation/` か、クラウド環境の git の中継（`localhost` の `/git/tktcorporation/`）のリポジトリだけ
  （owner は `REPO_HOOKS_BRIDGE_OWNERS` で変えられる）。
- 実行する command は配布元の設定に書いたものなので、リポジトリの設定から任意のコマンドが実行されることはない。ただし command が呼ぶ
  スクリプトはチェックアウト中の作業ツリーのものなので、フォークからの PR のブランチのスクリプトを誰の確認も無く動かさないよう、
  origin のブランチに無いコミットのうち、ほかから取り込んだものが HEAD にあれば動かさない。
  - origin のブランチとは、origin と同じ GitHub リポジトリを指すリモートの名前の下の `refs/remotes/<リモート>/*` と、`FETCH_HEAD` のうち
    そのリポジトリのブランチ・タグの行。それ以外の `refs/remotes/*`・`refs/pull/*`、`refs/heads/` 以外から写した ref、`refs/pull/*` や
    別のリポジトリを追うブランチに載るコミットは信頼しない。手元で作って未 push のコミットは動かす。
- セッションをそのリポジトリ（かその worktree の本体）で始め、Claude Code 自身が hooks を読んでいるときは何もしない。

### 動かせなかったとき

設定を読めない、同じ hook を持つリポジトリを 2 つ以上触る、信頼しないコミットがある、のどれかで動かせなかったときは、
配布元の hook が `onFailure: "block"` なら exit 2 で止め、ほかは `systemMessage` で知らせる（同じ知らせは同じセッションで 1 回だけ）。

## 限界

- 動くのは、このリポジトリの `.claude/settings.json` にある hook だけ。リポジトリが独自に足した hook は動かない（配布元へ足す）。
- 生成するのは `command` 型の hook だけ。ほかの型や、写し方を決めていないキーを持つ hook があると生成を止める。
  command に `${CLAUDE_PROJECT_DIR}` のような波括弧付きの置き換えがあっても止める（実行形式の引数では Claude Code がセッションの値へ
  置き換えてしまうため。波括弧なしの `$CLAUDE_PROJECT_DIR` は sh がリポジトリの値で展開する）。
- 取り込んだコミットの見分けは手元の git の記録による。取り込んだ後に `FETCH_HEAD` が上書きされた、パッチを当てた、作業ツリーに
  直接書いた、などの場合は見分けられない。hooks は検査の早期の知らせで、守るべき規則の最終的な強制は CI の必須チェックで行う。
- `/cd` でリポジトリへ移ったセッションでは、Claude Code 自身もリポジトリの hooks を読むので二重に動きうる。
- エラーの表示には `[plugin:repo-hooks]` が付く。

## 有効にする手順

アカウントごとに 1 回行う。claude.ai の **Customize → Plugins → Add → Add marketplace** で
`tktcorporation/.github` を追加し、`repo-hooks` を有効にする。新しく始めたセッションから効く。
手元の Claude Code では次の 2 行で入る。

```text
/plugin marketplace add tktcorporation/.github
/plugin install repo-hooks@tktcorporation
```
