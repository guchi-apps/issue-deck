# 静的解析（LintとCodeQL）

型チェックと通常のLintを通ってしまう不具合を、機械で見つけるための仕組み（#6740）。

## 型の情報を使うLint

`eslint.config.mjs`で、`src/`の本体コード（テストは除く）に掛ける。CIのLintで失敗する。

| 規則 | 見つけるもの |
| --- | --- |
| `@typescript-eslint/no-floating-promises` | `await`の付け忘れなど、結果も失敗も受け取らないPromise |
| `@typescript-eslint/no-misused-promises` | Promiseを返す関数を、戻り値を見ない場所（タイマー・イベントリスナー・`=> void`の型）へ渡す形や、条件式への混入 |

- `no-misused-promises`はJSXの属性を対象にしない（`checksVoidReturn.attributes: false`）。
  `onClick={async () => …}`の形が大半で、直しても挙動が変わらないため
- 直し方は、呼び出し先が自分で失敗を処理していれば`() => void load()`、していなければ
  `.catch(…)`で受ける。`void`だけを付けて失敗を捨てない
- 型の情報を使うLintはメモリを多く使う。CIのLintジョブは`NODE_OPTIONS`で上限を引き上げている

## CodeQL

`.github/workflows/codeql.yml`が週1回と手動実行で解析する。対象は`javascript-typescript`・
`actions`・`python`（Swiftは対象外）。PRでは走らせないため、新しい指摘に気付くのは最大1週間後。

```bash
gh workflow run codeql.yml --ref develop
```

結果はリポジトリの「Security」→「Code scanning」に出る（書き込み権限のある人だけが見られる）。

## 指摘の仕分け

指摘は1件ずつ、次のどれかにする。

- **直す**: 通常のPRで修正する
- **対象外**: 理由（誤検知・テストだけのコード・許容する）を付けて、Code scanningの画面でdismissする
- **後回し**: openのまま残し、理由はCode scanningの画面で扱う

### 公開の場に書く範囲

このリポジトリは公開だが、指摘の一覧は書き込み権限が無いと見られない。**未修正の指摘を
Issue・PR・コミット・`docs/`へ写さない。** 書いてよいのは件数・区分・修正済みの内容だけ。
後回しの指摘を別のIssueにする場合も、ファイル・行・攻撃の手順は書かない。
