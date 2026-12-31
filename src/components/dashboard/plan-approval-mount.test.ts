import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * 計画の承認パネル（#2061）が**PCとスマホの両方の詳細に出ている**ことを守る。
 *
 * **Issue詳細はPC版（`issue-detail.tsx`）とスマホ版（`mobile/mobile-issue-detail.tsx`）で
 * 別のコンポーネント**になっており、片方へ足しただけでは、もう片方は従来どおり
 * 「承認・修正はRemote Controlから伝えてください」しか出ない（実際にスマホ側が抜けていた）。
 *
 * 描画のテストで両方を確かめるにはそれぞれのモック一式が要るため、**置き忘れだけを**
 * ここで捕まえる。`data-check-user-target`（案内パネルの「計画へ移動」の行き先）も
 * 同じ理由で両方に要る。
 */
const DETAIL_SOURCES = [
  "src/components/dashboard/issue-detail.tsx",
  "src/components/dashboard/mobile/mobile-issue-detail.tsx",
] as const;

describe("計画の承認パネルの置き場所（#2061）", () => {
  it.each(DETAIL_SOURCES)("%s が計画パネルを描く", (path) => {
    const source = readFileSync(path, "utf8");
    expect(source).toContain("<PlanApprovalPanel");
  });

  it.each(DETAIL_SOURCES)("%s が「計画へ移動」の行き先を持つ", (path) => {
    const source = readFileSync(path, "utf8");
    expect(source).toContain('checkUserTargetProps("plan")');
  });

  it.each(DETAIL_SOURCES)("%s が確認待ちの案内へ計画待ちを渡す", (path) => {
    const source = readFileSync(path, "utf8");
    expect(source).toContain("planDecisionPending");
  });

  /**
   * #2158。**Issueを切り替えても詳細はマウントされたまま**なので、`key`が無いと
   * 前の計画に対して押した結果や書きかけの修正本文が次の計画へ持ち越される
   * （押していない計画に「承認を送りました」が出ていた）。
   */
  it.each(DETAIL_SOURCES)("%s が計画ごとにパネルを作り直す", (path) => {
    const source = readFileSync(path, "utf8");
    expect(source).toContain("key={planRequest.id}");
  });
});

/**
 * 質問の回答パネル（#2189）も同じ置き忘れを起こしうる。**計画パネルと同じ位置に出す**ので、
 * 守る内容も同じ（PC・スマホの両方に置く／案内の行き先を持つ／質問ごとに作り直す）。
 */
describe("質問の回答パネルの置き場所（#2189）", () => {
  it.each(DETAIL_SOURCES)("%s が質問パネルを描く", (path) => {
    const source = readFileSync(path, "utf8");
    expect(source).toContain("<QuestionAnswerPanel");
  });

  it.each(DETAIL_SOURCES)("%s が「質問へ移動」の行き先を持つ", (path) => {
    const source = readFileSync(path, "utf8");
    expect(source).toContain('checkUserTargetProps("question")');
  });

  it.each(DETAIL_SOURCES)("%s が確認待ちの案内へ質問待ちを渡す", (path) => {
    const source = readFileSync(path, "utf8");
    expect(source).toContain("questionAnswerPending");
  });

  it.each(DETAIL_SOURCES)("%s が質問ごとにパネルを作り直す", (path) => {
    const source = readFileSync(path, "utf8");
    expect(source).toContain("key={questionRequest.id}");
  });

  /**
   * #2742。前提のコメントはコメント欄からしか求められず、渡すのは詳細側の仕事になる。
   * 片方へ足し忘れると、そちらでは「上記の計画」がどこにも無いままになる。
   */
  it.each(DETAIL_SOURCES)("%s が質問の前提をパネルへ渡す", (path) => {
    const source = readFileSync(path, "utf8");
    expect(source).toContain("premise={questionPremise}");
  });

  /**
   * #2820。手作業の手順も前提と同じくIssue（本文とラベル）からしか求められない。
   * 片方へ足し忘れると、そちらでは「実施されましたか？」だけが出て何をすればよいか分からない。
   */
  it.each(DETAIL_SOURCES)("%s が質問の指す手順をパネルへ渡す", (path) => {
    const source = readFileSync(path, "utf8");
    expect(source).toContain("manualStep={questionManualStep}");
  });
});

/**
 * アーティファクトカードの表示位置（#2860・#2926）。
 *
 * **PC・スマホの2ファイルへ同じ並び替えを入れる作業では、片方だけ直った状態でも
 * 既存のテスト（「両方に`<PlanApprovalPanel`がある」等）は通ってしまう。** 順序そのものが
 * 要望なので、`indexOf`で実際のソース上の出現順を確かめる。
 *
 * #2926で「計画承認待ちの間だけ計画パネルの上、それ以外は対応PRの上」という出し分けに
 * なったため、`<IssueArtifactPanel`はソース上に2箇所出現する。1つ目（承認待ち版）が
 * 計画パネルより前、2つ目（通常版）が対応PRセクションより前であることをそれぞれ確かめる。
 */
describe("アーティファクトの表示位置（#2860・#2926）", () => {
  it.each(DETAIL_SOURCES)("%s で承認待ち版のアーティファクトが計画より前に出る", (path) => {
    const source = readFileSync(path, "utf8");
    const artifactIndex = source.indexOf("<IssueArtifactPanel");
    const planIndex = source.indexOf('<div {...checkUserTargetProps("plan")}>');
    expect(artifactIndex).toBeGreaterThan(-1);
    expect(planIndex).toBeGreaterThan(-1);
    expect(artifactIndex).toBeLessThan(planIndex);
  });

  it.each(DETAIL_SOURCES)("%s で通常版のアーティファクトが対応PRより前に出る", (path) => {
    // #4440で対応PRは共通部品`IssuePullRequestsSection`になり、並び（関連→対応PR）は
    // `IssueDetailLayout`が持つ。通常版（`variant="section"`）は関連スロットに渡す
    const source = readFileSync(path, "utf8");
    const sectionArtifactIndex = source.indexOf('variant="section"');
    const relatedIndex = source.indexOf("related={");
    const pullRequestsIndex = source.indexOf("<IssuePullRequestsSection");
    expect(sectionArtifactIndex).toBeGreaterThan(relatedIndex);
    expect(relatedIndex).toBeGreaterThan(-1);
    expect(pullRequestsIndex).toBeGreaterThan(-1);
    expect(sectionArtifactIndex).toBeLessThan(pullRequestsIndex);
  });

  it.each(DETAIL_SOURCES)("%s がアーティファクトを計画承認待ちの有無で出し分ける", (path) => {
    const source = readFileSync(path, "utf8");
    expect(source).toContain("{planDecisionPending && (");
    expect(source).toContain("{!planDecisionPending && !questionAnswerPending && (");
  });

  it.each(DETAIL_SOURCES)(
    "%s で計画なしの質問待ちのアーティファクトが質問パネルより前に出る（#3686）",
    (path) => {
      const file = readFileSync(path, "utf8");
      // 通常の詳細の並びを見る。全画面の確認待ちの分岐はこの手前にある
      const source = file.slice(file.lastIndexOf("<ArtifactPreviewProvider"));
      const questionArtifact = "{questionAnswerPending && !planDecisionPending && (";
      const artifactIndex = source.indexOf(questionArtifact);
      const questionIndex = source.indexOf('<div {...checkUserTargetProps("question")}>');
      expect(artifactIndex).toBeGreaterThan(-1);
      expect(questionIndex).toBeGreaterThan(-1);
      expect(artifactIndex).toBeLessThan(questionIndex);
    },
  );
});
