# legal-wording

利用規約・プライバシーポリシー・特定商取引法に基づく表記が、書きすぎになるのを防ぐ検査。書き方の基準は
[legal-doc-writing スキル](../../.claude/skills/legal-doc-writing/SKILL.md) が持つ。

| 起きたこと                                                                             | 動き                                                                               |
| -------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| 保存や通信の方式、コマンド名、記録の単位、（期間を書かないと決めた文書で）日数が入った | lint・コミット前・CI が落ちる                                                      |
| 文面を変えたのに改訂日か版が古いまま、または前の値へ戻った                             | lint・コミット前・CI が落ちる                                                      |
| 文面を変えた                                                                           | 足した文と「1 文ずつ確かめる」の基準を、エージェントの文脈・lint・コミット前に出す |
| 文面を変えていない                                                                     | コミット前とフックは案内を出さない                                                 |

改訂日を base から動かしていれば通し、PR の途中で文面を直した日までは追わない。base と同じ日付のままなら、その日付までに今の文面がブランチにあったかで見る。2 つの改訂が並行し、片方の文面を捨ててまとめたときの日付の古さは見つけない（版が元のままか、前の値へ戻ったかは見つける）。前の値へ戻ったかを見るのは、日付で始まる値だけ。`git commit --amend` は最初の日付を残すので、後の日に直しても気づかない。

語の検査は、Markdown の 1 行、TypeScript の文字列 1 つごとに行う。行や文字列をまたいだ語と、漢数字や英単語で書いた期間は見つけない。互いに参照しない定数の間で文を移すと、同じ文でも変更とみなす。`constants` に定数を足したときも同じ。

分類と目的で書けているか、約束を足しすぎていないかは、文の意味を読まないと決まらないので落とさない。

## 入れ方

依存は無く、TypeScript をそのまま動かせる Node.js（22.18 以上）で動く。

1. `.config/legal-wording.json` に、検査する文書を書く。項目の意味は [config.ts](config.ts)、文面を読めるのは
   Markdown のファイルと、TypeScript の定数の中の文字列。文面が参照する定数も、同じファイルの中で宣言して `constants` に並べる。`NAME.key` の形の参照は読めないので、定数を分ける。関数や式で組み立てた文面は対象にしない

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
5. `__tests__/` は Bun 用なので、リポジトリのテストランナーの対象から `scripts/legal-wording/` を外す

積み重ねた PR では、CI は下の PR のブランチと比べ、手元では default branch と比べる。手元で CI と同じに見るには
`GITHUB_BASE_REF=<下の PR のブランチ>` を付けて実行する。

法令やプラットフォームの求めで書く語句が規則に当たるときは、文書の `exemptions` に理由を付けて足す。
