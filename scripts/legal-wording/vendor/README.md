# 同梱しているもの

`babel-parser.js` は [@babel/parser](https://babeljs.io/docs/babel-parser) 8.1.9 の `lib/index.js`（MIT、`LICENSE`）を、変えずに置いたもの。依存を足さずに配れるよう、1 ファイルで動くこれを使う。

更新が要るのは、読む対象のファイルが新しい構文を使い、検査が構文の誤りとして止まったとき。

```bash
cd "$(mktemp -d)" && npm pack @babel/parser@<版> && tar xzf *.tgz
# package/lib/index.js を babel-parser.js に、package/LICENSE を LICENSE に写し、上の版を書き換える
```
