# legal-wording

利用規約・プライバシーポリシー・特定商取引法に基づく表記が、書きすぎになるのを防ぐ検査。書き方の基準は
[legal-doc-writing スキル](../../.claude/skills/legal-doc-writing/SKILL.md) が持つ。

| 起きたこと                                                                             | 動き                                                                                          |
| -------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| 保存や通信の方式、コマンド名、記録の単位、（期間を書かないと決めた文書で）日数が入った | lint・コミット前・CI が落ちる                                                                 |
| 文面を変えたのに改訂日か版が古いまま、または前の値へ戻った                             | lint・コミット前・CI が落ちる                                                                 |
| 文書のファイル、文面、改訂日か版のどれかを読めない                                     | lint・コミット前・CI が落ちる。フックは、文面を読めない間、そのファイルを編集するたびに伝える |
| 文面を変えた                                                                           | 足した文と「1 文ずつ確かめる」の基準を、エージェントの文脈・lint・コミット前に出す            |
| 文面を変えていない                                                                     | コミット前とフックは案内を出さない                                                            |

改訂日を base から動かしていれば通し、PR の途中で文面を直した日までは追わない。base と同じ日付のままなら、その日付までに今の文面がブランチにあったかで見る。2 つの改訂が並行し、片方の文面を捨ててまとめたときの日付の古さは見つけない（版が元のままか、前の値へ戻ったかは見つける）。前の値へ戻ったかを見るのは、日付で始まる値だけ。`git commit --amend` は最初の日付を残すので、後の日に直しても気づかない。

語の検査は、Markdown の 1 行、TypeScript の値 1 つごとに行う。`${NAME}` で埋め込んだ値は、埋め込んだ後の文で見る。行や別々の値をまたいだ語と、漢数字や英単語で書いた期間は見つけない。`constants` に並べた定数の間で文を移したときと、定数を足したときは、同じ文でも変更とみなす。キーの名前と、値がどのキーやどの配列に入っているかは比べない。キーで見出しを出し分ける作りでは、キーの変更と、順番を変えずに隣の項目へ移した変更を見つけない。

分類と目的で書けているか、約束を足しすぎていないかは、文の意味を読まないと決まらないので落とさない。

## 入れ方

依存を足す必要は無く（構文の読み取りに使う [@babel/parser](vendor/README.md) は同梱している）、TypeScript をそのまま動かせる Node.js（22.18 以上）で動く。

1. `.config/legal-wording.json` に、検査する文書を書く。項目の意味は [config.ts](config.ts)、文面を読めるのは
   Markdown のファイルと、TypeScript のファイルの直下で宣言した `const`。値は、文字列・テンプレート・数値・真偽値・`null`・配列・オブジェクトと、同じファイルの `const` の参照（`NAME`・`...NAME`・`${NAME}`）で書く（`as const` や `satisfies` は付けてよい）。`${NAME}` で文に埋め込めるのは、文字列や数値などの 1 つの値だけ。参照先は自動でたどる。文に後から差し込む文面（`{trialTerms}` に入る定数など）は、`constants` にも並べる。ほかの書き方（import した値、`NAME.key`、関数の呼び出し、条件式、`+`）は、見落とさないよう止める

   ```json
   {
     "timeZone": "Asia/Tokyo",
     "documents": [
       {
         "name": "プライバシーポリシー",
         "path": "src/copy.ts",
         "constants": ["PRIVACY_SECTIONS"],
         "revision": {
           "path": "src/versions.ts",
           "pattern": "privacy: \"([^\"]+)\"",
           "everyChange": true
         },
         "forbidsDurations": true
       }
     ]
   }
   ```

2. lint に `node scripts/legal-wording/cli.ts` を足す。CI では base との分岐点まで履歴を取る（`fetch-depth: 0`）
3. git の pre-commit から `node scripts/legal-wording/cli.ts --staged` を呼ぶ
4. `.claude/hooks/project/post-edit/legal-wording.ts` と `post-bash/legal-wording.ts` に、`hook.ts` を import するだけの
   スクリプトを置く
5. リポジトリの整形・lint・テストランナーの対象から `scripts/legal-wording/` を外す。`vendor/` は変えずに配るもの、`__tests__/` は Bun 用のため

積み重ねた PR では、CI は下の PR のブランチと比べ、手元では default branch と比べる。手元で CI と同じに見るには
`GITHUB_BASE_REF=<下の PR のブランチ>` を付けて実行する。

法令やプラットフォームの求めで書く語句が規則に当たるときは、文書の `exemptions` に理由を付けて足す。
