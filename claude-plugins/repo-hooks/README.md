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
  ほかに、Bash と、配布元が PreToolUse で見る MCP のツールの matcher（`mcp__` を含み Bash に当たらないもの）へ `scripts/outside-repo-notice.mjs` を足す（下の「対象のリポジトリ」）。
- `scripts/run-repo-hook.mjs` は、入力から対象のリポジトリを決め、**そのリポジトリ自身の設定が同じイベント・matcher・command・
  `onFailure`・`if` の hook を持つときだけ**、リポジトリを `CLAUDE_PROJECT_DIR` にして `sh -c <command>` で実行する。stdout・stderr・終了コードはそのまま返す。
  作業ディレクトリは入力の `cwd`（ファイルのパスで決めたときはリポジトリの最上位）にし、stdin の入力の `cwd` もその作業ディレクトリにそろえて渡す。
  - 配布がまだ届いていないリポジトリや、hook を外したり条件を変えたりしたリポジトリでは何もしない。動くのは、配布元とリポジトリの
    両方に同じ形である hook だけになる（matcher の省略・空文字・`*` は同じものとして比べる）。
  - 止められたら（SIGTERM・SIGINT・SIGHUP）、子を孫プロセスごと止める。子が終われば、孫プロセスが残っていてもすぐ終える。
  - 何をしたかを `${CLAUDE_PLUGIN_DATA}/run-repo-hook.log` に 1 行ずつ残す（発火の確認用）。
- このリポジトリの CI は、`hooks/hooks.json` が `.claude/settings.json` から生成したものと一致することを確かめる（`generate-hooks.mjs --check`）。
- 利用者と Claude へ出す文は `scripts/message.mjs` の `say` だけで作る。差し込む値（リポジトリ・ブランチ・パスの名前、エラーの文）は
  ほかの人が名付けうるので、一律に 1 行の JSON の文字列として引用する。stderr と hook の出力へ書く関数は `say` で作った文しか受け付けない。
  加えて、セッションで動くスクリプトが `say` の外で文をテンプレートや `+` で組み立てること、出力へ直接書くことを、テスト
  （`scripts/message-boundary.test.mjs`）が静的に止める。

### 対象のリポジトリ

- 対象は、設定（`.claude/settings.json` か `settings.local.json`）を持ち、下の owner に当たる git リポジトリ。サブモジュールがそうでなければ、
  親へたどってそうなるリポジトリにする。`.git` の中（ワークツリーやサブモジュールの git ディレクトリを含む）は、最初の `.git` の手前の
  作業ツリーとして扱う。`onFailure: "block"` の hook は、cwd とファイルのパスのそれぞれからたどった並びのうち owner に当たるリポジトリすべての信頼を、設定を読む前に確かめる。
- 対象は入力の `cwd` だけで決める。`cwd` は Claude が `cd` した後のディレクトリになる（hooks の文書の共通の入力）。`cwd` がそうした
  リポジトリの中なら、ほかのリポジトリを触る呼び出しでもそのリポジトリにする（Claude Code もセッションのディレクトリの設定で動く）。
- `cwd` がリポジトリの外なら、ファイルのツールが触るパス（`file_path`・`notebook_path`・`path`）のリポジトリにする。
- コマンドの文字列（`cd`・`git -C` の行き先）や、ツールの入力のリポジトリ名からは推し量らない。推し量ると、書き方の数だけ取り違える
  経路ができ、取り違えると別のリポジトリの検査が代わりに走る。
- `cwd` がリポジトリの外のまま git・gh や GitHub のツールを使うと、どの hook も動かない。そのときは `scripts/outside-repo-notice.mjs` が、
  `cwd` の直下にある設定（`.claude/settings.json` か `settings.local.json`）を持つリポジトリへの `cd` を、Claude には毎回（`additionalContext`）、利用者にはセッションで 1 回
  （`systemMessage`）知らせる。止めはしない。リポジトリの外の操作の最後の守りは、リポジトリ側の git の pre-push と CI の必須チェックになる。
- 実行するのは、`origin` が `github.com/tktcorporation/` か、クラウド環境の git の中継（`localhost` か `127.0.0.1` の `/git/tktcorporation/` か `/git/github.com/tktcorporation/`、
  `api.anthropic.com/v1/code/agent-proxy/git/github.com/tktcorporation/`）のリポジトリだけ
  （owner は `REPO_HOOKS_OWNERS` で変えられる）。origin の URL は `insteadOf` で書き換える前の設定の値を読み、URL が 2 つ以上あれば認めない。
- 実行する command は配布元の設定に書いたものなので、リポジトリの設定から任意のコマンドが実行されることはない。ただし command が呼ぶ
  スクリプトはチェックアウト中の作業ツリーのものなので、フォークからの PR のブランチのスクリプトを誰の確認も無く動かさないよう、
  origin のブランチに無いコミットのうち、ほかから取り込んだものが HEAD にあれば動かさない。
  - origin のブランチとは、origin と同じ GitHub リポジトリを指すリモートの名前の下の `refs/remotes/<リモート>/*` と、`FETCH_HEAD` のうち
    そのリポジトリのブランチ・タグの行。それ以外の `refs/remotes/*`・`refs/pull/*`、`refs/heads/` 以外から写した ref（origin のタグを写す refspec も、タグは手元で作れるので信頼の材料にしない）、origin と別のリポジトリを指すリモートの
    fetch の refspec が写す先の ref（`refs/fork/*` など名前空間によらない）、`refs/pull/*` や別のリポジトリを追うブランチ（今いるブランチに限らない）に載るコミットは
    信頼しない。途中のマージ・cherry-pick・revert・rebase が取り込もうとしているコミット（`MERGE_HEAD` など）も HEAD のものとして確かめる。
    手元で作って未 push のコミットは動かす。
- セッションを始めたディレクトリが設定を持つリポジトリの最上位で、Claude Code 自身がフォルダの hooks を動かすセッションでは、どのリポジトリでも何もせず、
  リポジトリの外にいることも知らせない（`~/.claude/settings.json` のような利用者の設定は数えない）。
  同じリポジトリなら二重に動き、別のリポジトリへ cd したときは Claude Code 自身が始めたリポジトリの hooks を動かすため。

### 動かせなかったとき

対象のリポジトリは決まったが設定を読めない、ファイルのパスがその hook を持つリポジトリ 2 つにまたがる、信頼しないコミットがある、のどれかで動かせなかったときは、
配布元の hook が `onFailure: "block"` なら失敗（exit 1）として返す。止めるかどうかは、Claude Code がその hook の `onFailure` に従って
イベントごとに決める（`Stop` や `async` の hook では止めない）。信頼しないコミットの設定はその hook を消したり条件を変えたりできるので、
`onFailure: "block"` の hook は、リポジトリの設定がその hook を持つかを読む前に信頼を確かめる。また対象を決める前に、`cwd` とファイルのパスから
上へたどった `.git` を持つディレクトリをすべて git で開き、1 つでも開けない（git が無い、`safe.directory` で拒まれる、設定が壊れているなど）ときは
失敗として返す。ほかの hook では `systemMessage` で知らせるだけで、ツールの呼び出しは止めない（同じ理由の知らせは同じセッションで 1 回だけ）。

## 限界

- 動くのは、このリポジトリの `.claude/settings.json` にある hook だけ。リポジトリが独自に足した hook は動かない（配布元へ足す）。
- 生成するのは `command` 型の hook だけ。ほかの型や、写し方を決めていないキーを持つ hook があると生成を止める。次の場合も止める。
  - command・matcher・`if` に `${CLAUDE_PROJECT_DIR}` のような波括弧付きの置き換えがある（名前によらず止める）。Claude Code がプラグインの hook の command と args の中で
    セッションの値へ置き換えてしまうため（プラグインの manifest の文書）。波括弧なしの `$CLAUDE_PROJECT_DIR` は sh がリポジトリの値で展開する。
  - ファイルのツール（Edit・Write・Read など）の `if` を持つ。`if` のパスは、相対なら作業ディレクトリ、`/` 1 つで始まれば設定ファイルの
    場所を基準に当たり（hooks の文書）、クラウドのスレッドではリポジトリが作業ディレクトリの下にあるとは限らず、生成した hook は
    プラグインの中にあるため、どの書き方でもリポジトリのファイルに当たる保証が無い。パスの判定は command の中で行う。
- 取り込んだコミットの見分けは手元の git の記録による。取り込んだ後に `FETCH_HEAD` が上書きされた、パッチを当てた、作業ツリーに
  直接書いた、`git checkout <ref> -- <パス>`・`git restore --source` でファイルだけを持ち込んだ、`git cherry-pick -n`・`git merge --squash` で HEAD を変えずに取り込んだ、`git checkout --orphan` で
  コミットの無いブランチへ移った、cherry-pick・rebase・`git am` を終えてコミットを作り直した（見分けるのは途中の状態だけ）、
  追跡の設定の無いブランチやタグへ取り込んだ（`git fetch <URL> pr:pr`、`gh pr checkout` が作るブランチを元にしたブランチなど）、
  手で `git fetch origin pull/<n>/head:refs/remotes/origin/<名前>` のように origin の名前の下へ取り込んだ、
  などの場合は見分けられない。git が取り込み元を残さない操作や状態はほかにもあり、この検査はそれらを網羅しない補助である。
- hook を動かす作業ディレクトリは、確かめたリポジトリの中だけにする。cwd が対象より下のサブモジュールの中なら、対象までの間のリポジトリを
  owner によらず確かめてから、そこで動かす（bun や lint は作業ディレクトリとその上の設定を読むため）。
- `onFailure: "block"` でない hook は、設定がその hook を持つかを読んでから信頼を確かめる（hook のたびに git を読まないため）。
  信頼しないコミットが hook や設定を消すと、その hook は信頼しないことの知らせも出さずに何もしない。git がリポジトリを読めないときも何もしない。
  hook は作業ツリーの lint・テスト・設定を動かすので、hook の設定やスクリプトだけをデフォルトブランチから読んでも、フォークのコードは
  止められない（GitHub Actions の `pull_request_target` で PR のコードを動かすのと同じ形）。hooks は検査の早期の知らせで、
  守るべき規則の最終的な強制は git の pre-push と CI の必須チェックで行う。
- ラッパーが SIGKILL で止められると、子とその下のプロセスは止められずに残る。
- hook 1 つごとに node のプロセスが 1 つ起動し、対象のリポジトリを判定し直す。その時間は写した `timeout` の中に入る。
- `cwd` がリポジトリの外のときの `Stop` などは、どのリポジトリの hook も動かさない。
- `cd` が次の呼び出しへ持ち越されるのはメインのセッションで、行き先が作業ディレクトリの中のときだけ。サブエージェントの Bash は
  呼び出しごとに作業ディレクトリへ戻るので、リポジトリの外から始まるサブエージェントの git・gh は hooks を通らない（`cd <repo> && git push` と
  1 つのコマンドに書いても、hook の入力の `cwd` は呼び出しを始めたときの場所になる）。その操作の守りはリポジトリの git の pre-push と
  CI の必須チェックになる。
- 知らせは git・gh の語と配布元の MCP の matcher で出すかを決めるだけで、どのリポジトリかは読まない。`echo use git` のように
  実行しない語でも出ることがあり、変数やスクリプトの中で git を呼ぶ書き方では出ない。
- `/cd` でリポジトリへ移ったセッションでは、Claude Code 自身もリポジトリの hooks を読むので二重に動きうる。
- 設定のあるリポジトリで始めた手元のセッションでは中継しないので、別のリポジトリへ cd すると、そのリポジトリだけが持つ hooks は動かない
  （動くのは始めたリポジトリの hooks）。
- エラーの表示には `[plugin:repo-hooks]` が付く。
- Linux と macOS だけで動く（`sh` とプロセスグループを使う）。
- クラウドのスレッドで Claude Code 自身がリポジトリの hooks を読んでいないことは、文書に無い環境変数
  `CLAUDE_CODE_STARTER_READS_FOLDER_SETTINGS=0` で判定する（クラウドのスレッドで確かめた値）。この変数が無くなり、かつ
  `CLAUDE_PROJECT_DIR` がリポジトリの中を指す環境では、Claude Code が読んでいるものと見なして動かさない。Claude Code の更新後は
  ログで発火を確かめる。

## 有効にする手順

アカウントごとに 1 回行う。claude.ai の **Customize → Plugins → Add → Add marketplace** で
`tktcorporation/.github` を追加し、`repo-hooks` を有効にする。新しく始めたセッションから効く。
`plugin.json` に `version` を置いていないので、更新はコミットで判定される（`version` を置くと、変えるまでその版に固定される）。
手元の Claude Code では次の 2 行で入る。

```text
/plugin marketplace add tktcorporation/.github
/plugin install repo-hooks@tktcorporation
```
