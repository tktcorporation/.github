/** `babel-parser.js` のうち、`../wording.ts` が使う分の型。値の形は、読み取れる種類だけを並べる */
type At = {
  readonly start: number;
  readonly end: number;
  readonly loc: { readonly start: { readonly line: number } };
};

export type Expression = At &
  (
    | { readonly type: 'StringLiteral'; readonly value: string }
    | { readonly type: 'NumericLiteral'; readonly value: number }
    | { readonly type: 'BooleanLiteral'; readonly value: boolean }
    | { readonly type: 'NullLiteral' }
    | {
        readonly type: 'TemplateLiteral';
        readonly quasis: readonly { readonly value: { readonly cooked: string } }[];
        readonly expressions: readonly Expression[];
      }
    | {
        readonly type: 'ArrayExpression';
        /** `[a, , b]` の空いた所は null */ readonly elements: readonly (Expression | null)[];
      }
    | { readonly type: 'ObjectExpression'; readonly properties: readonly Expression[] }
    | {
        readonly type: 'ObjectProperty';
        readonly computed: boolean;
        readonly key:
          | { readonly type: 'Identifier'; readonly name: string }
          | {
              readonly type: 'StringLiteral' | 'NumericLiteral';
              readonly value: string | number;
            };
        readonly value: Expression;
      }
    | { readonly type: 'SpreadElement'; readonly argument: Expression }
    | {
        readonly type: 'TSAsExpression' | 'TSSatisfiesExpression' | 'TSNonNullExpression';
        readonly expression: Expression;
      }
    | { readonly type: 'Identifier'; readonly name: string }
  );

export type Statement = {
  readonly type: string;
  readonly declaration?: Statement | null;
  readonly kind?: string;
  readonly declarations?: readonly {
    readonly id: { readonly type: string; readonly name?: string };
    readonly init?: Expression | null;
  }[];
};

/** 構文の誤りがあれば例外を投げる */
export function parse(
  source: string,
  options: { readonly sourceType: 'module'; readonly plugins: readonly string[] },
): { readonly program: { readonly body: readonly Statement[] } };
