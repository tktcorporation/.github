/** 質問の記録のテスト用の例。review-question.ts と record-pr-review.ts のテストが使う。 */
export const validQuestion = {
  decision: '一覧ページの速度改善を、いま公開して効果を測るか。',
  purpose: '表示の遅さで離脱する人を減らすため。変更は済み、効果の測定が残っている。',
  options: [
    {
      name: '公開して測る',
      happens: '最後の確認レビューを 1 回だけ行い、PR を出します。',
      tradeoff: '誤りが残っていれば、測り直しになります。',
    },
    {
      name: 'もう一度見直してから公開する',
      happens: 'レビューを続け、指摘が無くなってから PR を出します。',
      tradeoff: '効果が分かるのは、その分あとになります。',
    },
  ],
  recommendation: {
    option: '公開して測る',
    reason: '誤りが残っていても、利用者には影響しません。',
  },
  review: '3 回で 5 件、2 件、1 件と減り、全部直しました。',
};

/** 進め方の名前だけを並べた質問。何を決めるかも、選ぶと何が起きるかも書いていない。 */
export const nameOnlyQuestion = {
  review: validQuestion.review,
  options: [{ name: '出す' }, { name: '続ける' }, { name: '方針を変える' }],
  recommendation: { option: '出す', reason: '指摘の件数が減っているため。' },
};
