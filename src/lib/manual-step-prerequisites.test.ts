import { describe, expect, it } from "vitest";

import {
  appendPrerequisiteReference,
  collectPrerequisiteReferences,
  describeIssueStage,
  extractExplicitPrerequisites,
  extractManualStepReferences,
  formatManualStepReference,
  resolveManualStepPrerequisites,
  summarizeManualStepPrerequisites,
} from "@/lib/manual-step-prerequisites";
import { computeIssueDependents } from "@/lib/issue-dependents";
import { computeManualStepAttention } from "@/lib/manual-step-attention";
import { AI_REVIEW_NONE } from "@/lib/github/check-rollup";
import type { Issue } from "@/types/issue";
import type { IssuePullRequest } from "@/types/pull-request";

const REPO = "guchi-apps/issue-deck";

function makeIssue(overrides: Partial<Issue> = {}): Issue {
  return {
    id: String(overrides.number ?? 1),
    number: 1,
    title: "サンプルIssue",
    body: "",
    state: "open",
    stateReason: null,
    repositoryFullName: REPO,
    repositoryPrivate: false,
    repositoryArchived: false,
    author: { login: "author-user" },
    assignee: null,
    labels: [],
    milestone: null,
    commentCount: 0,
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-01T00:00:00.000Z",
    closedAt: null,
    checkUserLabeledAt: null,
    qaAnswerPendingAt: null,
    lastCommentAt: null,
    dispatchPendingAt: null,
    manualStepVerifiedAt: null,
    projectStatus: null,
    htmlUrl: `https://github.com/${REPO}/issues/${overrides.number ?? 1}`,
    hasUnreadComments: false,
    ...overrides,
  };
}

function makePullRequest(overrides: Partial<IssuePullRequest> = {}): IssuePullRequest {
  return {
    number: 1,
    htmlUrl: `https://github.com/${REPO}/pull/${overrides.number ?? 1}`,
    title: "サンプルPR",
    state: "open",
    draft: false,
    merged: false,
    baseRef: "develop",
    ciStatus: null,
    mergeJudgement: { state: "unknown", step: null, runUrl: null, aiReview: AI_REVIEW_NONE },
    mergeable: true,
    repairRun: null,
    linkedIssueNumber: null,
    role: null,
    reviewVerdict: null,
    headSha: "1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b",
    iosPrecheck: null,
    ...overrides,
  };
}

const BODY = [
  "## 前提条件",
  "",
  "- 実行するデバイス: VPS",
  "- カレントディレクトリ: `/var/www/issue-deck`",
  "- Gitブランチ: `develop`",
  "- 先に完了している必要があるIssue・PR: #1690 がmainへ反映された後、#1704 がマージされた後",
  "",
  "## やること",
  "",
  "- [ ] .envを更新する",
  "",
  "```bash",
  "# コードブロックの中の #9999 は拾わない",
  "gh issue view 9999",
  "```",
  "",
  "## 関連",
  "",
  "- 起点Issue: #1662",
].join("\n");

describe("extractManualStepReferences", () => {
  it("前提条件の節の参照と起点Issueを拾う", () => {
    expect(extractManualStepReferences(BODY, REPO, 1712)).toEqual([
      { repositoryFullName: REPO, number: 1690, origin: false, explicit: true },
      { repositoryFullName: REPO, number: 1704, origin: false, explicit: true },
      { repositoryFullName: REPO, number: 1662, origin: true, explicit: false },
    ]);
  });

  it("前提条件の節のコードブロックの中は拾わない", () => {
    const body = [
      "## 前提条件",
      "",
      "```bash",
      "gh issue view 1 # 前提 #4242",
      "```",
      "",
      "- 先に完了している必要があるIssue・PR: なし",
    ].join("\n");

    expect(extractManualStepReferences(body, REPO, 1712)).toEqual([]);
  });

  it("別リポジトリを指した参照はそのリポジトリのものとして扱う", () => {
    const body = "## 前提条件\n\n- 先に完了している必要があるIssue・PR: guchi-apps/vps#88\n";

    expect(extractManualStepReferences(body, REPO, 1712)).toEqual([
      { repositoryFullName: "guchi-apps/vps", number: 88, origin: false, explicit: true },
    ]);
  });

  it("自分自身への参照と重複は除く", () => {
    const body = "## 前提条件\n\n- #1712 と #1690 と #1690\n";

    expect(extractManualStepReferences(body, REPO, 1712)).toEqual([
      { repositoryFullName: REPO, number: 1690, origin: false, explicit: true },
    ]);
  });

  it("前提条件にも書かれた起点Issueは1件にまとめ、起点として印を付ける", () => {
    const body = "## 前提条件\n\n- #1662 がmainへ反映された後\n\n## 関連\n\n- 起点Issue: #1662\n";

    // 書かれてもいるので`explicit`。起点から補っただけの前提と違い、相手が自分を待って
    // いても取り消さない（#2003）
    expect(extractManualStepReferences(body, REPO, 1712)).toEqual([
      { repositoryFullName: REPO, number: 1662, origin: true, explicit: true },
    ]);
  });

  it("前提条件の節が無ければ起点Issueだけを返す", () => {
    const body = "## やること\n\n- [ ] 実行する\n\n## 関連\n\n- 起点Issue: #1662\n";

    expect(extractManualStepReferences(body, REPO, 1712)).toEqual([
      { repositoryFullName: REPO, number: 1662, origin: true, explicit: false },
    ]);
  });
});

describe("resolveManualStepPrerequisites", () => {
  const references = extractManualStepReferences(BODY, REPO, 1712);

  it("進捗から3段階（実装・develop・main）を割り出す", () => {
    const issues = [
      makeIssue({ number: 1690, projectStatus: "Develop" }),
      makeIssue({ number: 1662, projectStatus: "Done", state: "closed" }),
    ];
    const pullRequests = [makePullRequest({ number: 1704 })];

    expect(
      resolveManualStepPrerequisites(references, issues, pullRequests, REPO).map((prerequisite) => ({
        number: prerequisite.number,
        kind: prerequisite.kind,
        stage: prerequisite.stage,
        satisfied: prerequisite.satisfied,
        stepIndex: prerequisite.stepIndex,
      })),
    ).toEqual([
      { number: 1690, kind: "issue", stage: "develop", satisfied: false, stepIndex: 1 },
      { number: 1704, kind: "pull-request", stage: "open", satisfied: false, stepIndex: null },
      { number: 1662, kind: "issue", stage: "done-main", satisfied: true, stepIndex: 2 },
    ]);
  });

  // Doneに達したIssueはcloseされる。closedを先に見ると全部「クローズ済み」になる
  it("Doneでcloseされたissueはmainへ反映済みとして扱う", () => {
    const issues = [makeIssue({ number: 1690, projectStatus: "Done", state: "closed" })];
    const [first] = resolveManualStepPrerequisites(
      [{ repositoryFullName: REPO, number: 1690, origin: false, explicit: true }],
      issues,
      [],
      REPO,
    );

    expect(first.stage).toBe("done-main");
    expect(first.label).toBe("mainへ反映済み");
  });

  it("Doneまで行かずに閉じられたIssueは待たない", () => {
    const issues = [makeIssue({ number: 1690, state: "closed", stateReason: "not_planned" })];
    const [first] = resolveManualStepPrerequisites(
      [{ repositoryFullName: REPO, number: 1690, origin: false, explicit: true }],
      issues,
      [],
      REPO,
    );

    expect(first.stage).toBe("closed");
    expect(first.satisfied).toBe(true);
  });

  it("developへマージしただけのPRは本番未反映として待ちに数える（#4223）", () => {
    const [first] = resolveManualStepPrerequisites(
      [{ repositoryFullName: REPO, number: 1704, origin: false, explicit: true }],
      [],
      [makePullRequest({ number: 1704, state: "closed", merged: true, baseRef: "develop" })],
      REPO,
    );

    expect(first).toMatchObject({ stage: "develop", satisfied: false });
  });

  it("マージ済みPRは満たされたものとして扱い、3段階には載せない", () => {
    const [first] = resolveManualStepPrerequisites(
      [{ repositoryFullName: REPO, number: 1704, origin: false, explicit: true }],
      [],
      [makePullRequest({ number: 1704, state: "closed", merged: true, baseRef: "main" })],
      REPO,
    );

    expect(first).toMatchObject({
      kind: "pull-request",
      stage: "merged",
      satisfied: true,
      stepIndex: null,
    });
  });

  // 取得範囲外というだけで実行できる手作業を止めない（manual-step-attentionと同じ向き）
  it("状態を取れなかった参照は待ちに数えない", () => {
    const [first] = resolveManualStepPrerequisites(
      [{ repositoryFullName: "guchi-apps/vps", number: 88, origin: false, explicit: true }],
      [],
      [],
      REPO,
    );

    expect(first).toMatchObject({ kind: "unknown", stage: "unknown", satisfied: true });
  });

  it("別リポジトリの同番号を取り違えない", () => {
    const issues = [
      makeIssue({ number: 88, repositoryFullName: "guchi-apps/car-care", title: "別リポジトリ" }),
      makeIssue({ number: 88, repositoryFullName: "guchi-apps/vps", title: "こちらが正しい" }),
    ];
    const [first] = resolveManualStepPrerequisites(
      [{ repositoryFullName: "guchi-apps/vps", number: 88, origin: false, explicit: true }],
      issues,
      [],
      REPO,
    );

    expect(first.title).toBe("こちらが正しい");
  });
});

describe("summarizeManualStepPrerequisites", () => {
  it("待つ相手が無ければ実行できる旨を返す", () => {
    const prerequisites = resolveManualStepPrerequisites(
      [{ repositoryFullName: REPO, number: 1662, origin: true, explicit: false }],
      [makeIssue({ number: 1662, projectStatus: "Done", state: "closed" })],
      [],
      REPO,
    );

    expect(summarizeManualStepPrerequisites(prerequisites, REPO)).toMatchObject({
      total: 1,
      satisfiedCount: 1,
      message: "前提はすべて満たされています。いま実行できます。",
    });
  });

  it("何を待っているのかまで含めた1行を返す", () => {
    const prerequisites = resolveManualStepPrerequisites(
      [
        { repositoryFullName: REPO, number: 1690, origin: true, explicit: true },
        { repositoryFullName: REPO, number: 1704, origin: false, explicit: true },
      ],
      [
        makeIssue({ number: 1690, projectStatus: "Develop" }),
        makeIssue({ number: 1704, projectStatus: "Implementation" }),
      ],
      [],
      REPO,
    );
    const summary = summarizeManualStepPrerequisites(prerequisites, REPO);

    expect(summary.satisfiedCount).toBe(0);
    expect(summary.blocking).toHaveLength(2);
    expect(summary.message).toBe(
      "まだ実行できません。#1690 がmainへ反映されるのを待ってください（ほか1件）。",
    );
  });
});

describe("formatManualStepReference", () => {
  it("同じリポジトリなら番号だけ、別リポジトリならfullNameを添える", () => {
    expect(
      formatManualStepReference({ repositoryFullName: REPO, number: 12, origin: false, explicit: true }, REPO),
    ).toBe("#12");
    expect(
      formatManualStepReference(
        { repositoryFullName: "guchi-apps/vps", number: 88, origin: false, explicit: true },
        REPO,
      ),
    ).toBe("guchi-apps/vps#88");
  });
});

const MANUAL_STEP_LABEL = { name: "71.manual-step", color: "d876e3", description: null };

// #2003: 実施順序を`## 前提条件`に書けば、手作業Issue以外でも画面に出る
describe("collectPrerequisiteReferences", () => {
  it("一般のIssueは`## 前提条件`だけを読み、`## 関連`の起点は前提にしない", () => {
    const issue = makeIssue({
      number: 38,
      body: "## 前提条件\n\n- 先に完了している必要があるIssue・PR: #39\n\n## 関連\n\n- 起点: #1997\n",
    });

    expect(collectPrerequisiteReferences(issue, [issue])).toEqual([
      { repositoryFullName: REPO, number: 39, origin: false, explicit: true },
    ]);
  });

  it("手作業Issueは今までどおり`## 関連`の起点も前提として補う", () => {
    const manualStep = makeIssue({
      number: 39,
      labels: [MANUAL_STEP_LABEL],
      body: "## 関連\n\n- 起点: #38\n",
    });

    expect(collectPrerequisiteReferences(manualStep, [manualStep])).toEqual([
      { repositoryFullName: REPO, number: 38, origin: true, explicit: false },
    ]);
  });

  // guchi-apps/subpc#38（起点）と#39（手作業）。放っておくと互いを待ち、
  // 実際の順序と逆向きの待ちだけが画面に出ていた
  it("起点が自分を前提として挙げていれば、起点から補った前提は取り消す", () => {
    const origin = makeIssue({
      number: 38,
      body: "## 前提条件\n\n- 先に完了している必要があるIssue・PR: #39\n",
    });
    const manualStep = makeIssue({
      number: 39,
      labels: [MANUAL_STEP_LABEL],
      body: "## 関連\n\n- 起点: #38\n",
    });

    expect(collectPrerequisiteReferences(manualStep, [origin, manualStep])).toEqual([]);
    expect(collectPrerequisiteReferences(origin, [origin, manualStep])).toEqual([
      { repositoryFullName: REPO, number: 39, origin: false, explicit: true },
    ]);
  });

  it("前提条件にも書いてある起点は取り消さない", () => {
    const origin = makeIssue({
      number: 38,
      body: "## 前提条件\n\n- #39\n",
    });
    const manualStep = makeIssue({
      number: 39,
      labels: [MANUAL_STEP_LABEL],
      body: "## 前提条件\n\n- #38 がmainへ反映された後\n\n## 関連\n\n- 起点: #38\n",
    });

    expect(collectPrerequisiteReferences(manualStep, [origin, manualStep])).toEqual([
      { repositoryFullName: REPO, number: 38, origin: true, explicit: true },
    ]);
  });
});

describe("extractExplicitPrerequisites", () => {
  it("`## 関連`の起点は含めない", () => {
    const issue = makeIssue({
      number: 39,
      labels: [MANUAL_STEP_LABEL],
      body: "## 前提条件\n\n- #12\n\n## 関連\n\n- 起点: #38\n",
    });

    expect(extractExplicitPrerequisites(issue).map((reference) => reference.number)).toEqual([12]);
  });
});

// #2003: 手作業はdevelopもmainも通らないので、3段階に載せると通っていない道を通ったように見える
describe("describeIssueStage", () => {
  it("未実施の手作業は3段階に載せない", () => {
    const stage = describeIssueStage(makeIssue({ number: 39, labels: [MANUAL_STEP_LABEL] }));

    expect(stage).toMatchObject({
      stage: "manual-pending",
      label: "手作業・未実施",
      satisfied: false,
      stepIndex: null,
      manualStep: true,
    });
  });

  it("実施してクローズされた手作業は満たされたものとして扱う", () => {
    const stage = describeIssueStage(
      makeIssue({ number: 39, labels: [MANUAL_STEP_LABEL], state: "closed" }),
    );

    expect(stage).toMatchObject({ stage: "manual-done", label: "実施済み", satisfied: true });
  });

  it("実施せず終わらせた手作業も待たない", () => {
    const stage = describeIssueStage(
      makeIssue({
        number: 39,
        labels: [MANUAL_STEP_LABEL],
        state: "closed",
        stateReason: "not_planned",
      }),
    );

    expect(stage).toMatchObject({ stage: "closed", label: "実施せず終了", satisfied: true });
  });
});

describe("summarizeManualStepPrerequisites（一般のIssue。#2003）", () => {
  it("実行できるかではなく、残っている前提の件数を出す", () => {
    const prerequisites = resolveManualStepPrerequisites(
      [{ repositoryFullName: REPO, number: 39, origin: false, explicit: true }],
      [makeIssue({ number: 39, labels: [MANUAL_STEP_LABEL] })],
      [],
      REPO,
    );

    expect(
      summarizeManualStepPrerequisites(prerequisites, REPO, { manualStep: false }).message,
    ).toBe("前提が1件残っています。#39 の手作業が実施されるのを待ってください。");
  });
});

describe("appendPrerequisiteReference", () => {
  it("既存の「先に完了している必要があるIssue・PR」の行へ書き足す", () => {
    const body = `## 前提条件

- 実行するデバイス: **VPS**
- 先に完了している必要があるIssue・PR: #1461

## やること
`;
    const updated = appendPrerequisiteReference(body, "guchi-apps/vps#103");
    expect(updated).toContain(
      "- 先に完了している必要があるIssue・PR: #1461、guchi-apps/vps#103",
    );
  });

  it("「なし」と書かれていれば置き換える", () => {
    const body = `## 前提条件

- 先に完了している必要があるIssue・PR: なし

## やること
`;
    const updated = appendPrerequisiteReference(body, "guchi-apps/subpc#12");
    expect(updated).toContain("- 先に完了している必要があるIssue・PR: guchi-apps/subpc#12");
    expect(updated).not.toContain("なし");
  });

  it("節はあるが行が無ければ、節の末尾へ足す", () => {
    const body = `## 前提条件

- 実行するデバイス: **DeskMini**

## やること
`;
    const updated = appendPrerequisiteReference(body, "guchi-apps/subpc#12");
    const lines = updated.split("\n");
    expect(lines.indexOf("- 先に完了している必要があるIssue・PR: guchi-apps/subpc#12")).toBe(
      lines.indexOf("- 実行するデバイス: **DeskMini**") + 1,
    );
  });

  it("節が無ければ`## やること`の前に作る", () => {
    const body = `## この作業でできるようになること

- 例。

## やること

- [ ] なにかする
`;
    const updated = appendPrerequisiteReference(body, "guchi-apps/vps#103");
    expect(updated.indexOf("## 前提条件")).toBeLessThan(updated.indexOf("## やること"));
    expect(
      extractManualStepReferences(updated, "guchi-apps/issue-deck", 1).map(
        (reference) => `${reference.repositoryFullName}#${reference.number}`,
      ),
    ).toContain("guchi-apps/vps#103");
  });

  it("すでに同じ参照があれば本文を変えない", () => {
    const body = `## 前提条件

- 先に完了している必要があるIssue・PR: guchi-apps/vps#103

## やること
`;
    expect(appendPrerequisiteReference(body, "guchi-apps/vps#103")).toBe(body);
  });

  it("書き足した参照は読み返せる", () => {
    const body = `## 前提条件

- 先に完了している必要があるIssue・PR: #1461

## やること
`;
    const updated = appendPrerequisiteReference(body, "guchi-apps/vps#103");
    const references = extractManualStepReferences(updated, "guchi-apps/issue-deck", 1).map(
      (reference) => `${reference.repositoryFullName}#${reference.number}`,
    );
    expect(references).toEqual(["guchi-apps/issue-deck#1461", "guchi-apps/vps#103"]);
  });
});

// #6370: 公開前の手作業が起点のmain反映を待つと、公開と待ち合う
describe("developへのマージで足りる前提（#6370）", () => {
  const body = (line: string) =>
    `## 前提条件\n\n- 先に完了している必要があるIssue・PR: ${line}\n\n## 関連\n\n- 起点Issue: #412\n`;
  const origin = makeIssue({ number: 412, projectStatus: "Develop" });
  const manual = (text: string) => makeIssue({ number: 413, labels: [MANUAL_STEP_LABEL], body: text });
  const resolve = (text: string, issues: Issue[] = [origin]) => {
    const issue = manual(text);
    return resolveManualStepPrerequisites(
      collectPrerequisiteReferences(issue, [...issues, issue]),
      issues,
      [],
      REPO,
    );
  };

  it.each([
    "#412 の実装PRがdevelopへマージ済み",
    "#412 がdevelopにマージされていること",
    "#412 の実装PRがdevelopへマージ済み（mainへの反映は待たない）",
    "#412 の実装PRが`develop`へマージ済み",
    "#412 の実装PRが `develop` へマージ済み",
    "#412 が **develop** ブランチへマージ済み",
  ])("「%s」はdevelopまで進んでいれば実行できる（起点にも条件を引き継ぐ）", (line) => {
    const prerequisites = resolve(body(line));
    expect(prerequisites).toMatchObject([{ number: 412, origin: true, stage: "develop", satisfied: true }]);
    expect(summarizeManualStepPrerequisites(prerequisites, REPO).message).toBe(
      "前提はすべて満たされています。いま実行できます。",
    );
  });

  it.each([
    "#412 がmainへ反映済み",
    "#412",
    "#412 がdevelopへマージされ、本番へデプロイ済み",
    "#412 がdevelopへマージ済み。#412 がmainへ反映された後",
  ])("「%s」はmainへの反映まで待つ", (line) => {
    expect(resolve(body(line))).toMatchObject([{ number: 412, stage: "develop", satisfied: false }]);
  });

  it("developへ入る前は待つ", () => {
    const implementing = makeIssue({ number: 412, projectStatus: "Implementation" });
    expect(resolve(body("#412 がdevelopへマージ済み"), [implementing])).toMatchObject([
      { number: 412, satisfied: false },
    ]);
  });

  it("条件は書かれた参照にだけ付き、区切りで並べた参照は共有する", () => {
    expect(
      extractManualStepReferences(body("#10、#11 がdevelopへマージ済み、#12 がmainへ反映済み"), REPO, 413).map(
        (reference) => [reference.number, reference.readyAt],
      ),
    ).toEqual([
      [10, "develop"],
      [11, "develop"],
      [12, undefined],
      [412, undefined],
    ]);
  });

  it("developへマージしたPRも、developで足りると書かれていれば待たない", () => {
    const pullRequests = [makePullRequest({ number: 500, state: "closed", merged: true, baseRef: "develop" })];
    const references = extractManualStepReferences(
      "## 前提条件\n\n- #500 がdevelopへマージ済み\n",
      REPO,
      413,
    );
    expect(resolveManualStepPrerequisites(references, [], pullRequests, REPO)).toMatchObject([
      { stage: "develop", satisfied: true },
    ]);
  });

  it("公開が待っている手作業は、前提に何も書かれていなくても起点のmain反映を待たない", () => {
    const text = `${body("なし")}\n<!-- issue-deck:publication-manual:0123456789abcdef -->\n`;
    expect(resolve(text)).toMatchObject([{ number: 412, origin: true, stage: "develop", satisfied: true }]);
    expect(resolve(body("未記載"))).toMatchObject([{ number: 412, satisfied: false }]);
    // 公開の目印が無い「なし」は起点を待たない（#6600）
    expect(resolve(body("なし"))).toEqual([]);
  });

  it("使い回した既存のIssueは、main・本番を待つと書かれた参照を待つ（#6378）", () => {
    const marker = "<!-- issue-deck:publication-manual:reused -->";
    for (const line of ["#412 がmainへ反映済み", "#412 が`develop`へマージされた後（本番で使うには`main`まで）"]) {
      expect(resolve(`${body(line)}\n${marker}\n`)).toMatchObject([{ number: 412, satisfied: false }]);
    }
  });

  it("公開が起票した手作業は、mainと書かれていても公開と待ち合わない（#6378）", () => {
    const text = `${body("#412 がmainへ反映済み")}\n<!-- issue-deck:publication-manual:aa -->\n`;
    expect(resolve(text)).toMatchObject([{ number: 412, satisfied: true }]);
  });

  it("公開の目印があっても、別リポジトリの参照はmainへの反映まで待つ（#6378）", () => {
    const issue = manual(`${body("guchi-apps/vps#10")}\n<!-- issue-deck:publication-manual:aa -->\n`);
    expect(
      collectPrerequisiteReferences(issue, [origin, issue]).map((reference) => [
        reference.repositoryFullName,
        reference.readyAt,
      ]),
    ).toEqual([
      ["guchi-apps/vps", undefined],
      [REPO, "develop"],
    ]);
  });

  it("一覧・左メニューの判定も一致する", () => {
    const ready = manual(body("#412 の実装PRがdevelopへマージ済み"));
    const waiting = manual(body("#412 がmainへ反映済み"));
    expect(computeManualStepAttention([ready], [origin, ready]).actionable).toBe(1);
    expect(computeManualStepAttention([waiting], [origin, waiting]).actionable).toBe(0);
  });
});

describe("前提が「なし」の手作業と、完了を待つ親（#6600）", () => {
  const manualStep = (body: string, overrides: Partial<Issue> = {}) =>
    makeIssue({ number: 58, labels: [MANUAL_STEP_LABEL], body, ...overrides });
  const numbers = (issue: Issue, issues: Issue[] = [issue]) =>
    collectPrerequisiteReferences(issue, issues).map((reference) => reference.number);
  const withItem = (value: string) =>
    `## 前提条件\n\n- 先に完了している必要があるIssue・PR: ${value}\n\n## 関連\n\n- 起点Issue: #56\n`;

  it.each(["なし", "無し", "なし。", "**なし**", "なし（実施済み）", "特になし"])(
    "「%s」なら起点を補わない",
    (value) => {
      expect(numbers(manualStep(withItem(value)))).toEqual([]);
    },
  );

  it.each(["", "未記載", "（DeskMiniの手作業Issue）"])("「%s」なら起点を補う", (value) => {
    expect(numbers(manualStep(withItem(value)))).toEqual([56]);
  });

  it("前提の行が無ければ起点を補う", () => {
    expect(numbers(manualStep("## 前提条件\n\n- その他の前提: なし\n\n## 関連\n\n- 起点: #56\n"))).toEqual([
      56,
    ]);
  });

  it("「なし」の補足に書かれた番号は、これまでどおり拾う", () => {
    expect(numbers(manualStep(withItem("なし（#40 は実施済み）")))).toEqual([40]);
  });

  const launchBody = (prerequisite: string) =>
    `<!-- new-app-launch: {"app":"a","repo":"guchi-apps/a","host":"","kind":"manual-vps","parent":"${REPO}#56"} -->\n\n${withItem(prerequisite)}`;

  it("立ち上げの親は、起点から補った前提でも、明記された前提でも待たない", () => {
    expect(numbers(manualStep(launchBody("guchi-apps/vps#9")))).toEqual([9]);
    expect(numbers(manualStep(launchBody("#56")))).toEqual([]);
  });

  const hierarchy = { children: null, parent: { repositoryFullName: REPO, number: 56 } };

  it("自分を前提に挙げる親は、明記されていても待たない", () => {
    const parent = makeIssue({ number: 56, body: "## 前提条件\n\n- #58\n" });
    const child = manualStep(withItem("#56"), { hierarchy });

    expect(numbers(child, [parent, child])).toEqual([]);
  });

  it("自分を挙げていない親は、明記どおり待つ", () => {
    const parent = makeIssue({ number: 56 });
    const child = manualStep(withItem("#56 がmainへ反映済み"), { hierarchy });

    expect(numbers(child, [parent, child])).toEqual([56]);
  });
});

describe("分割した子が親と待ち合わない（#6702）", () => {
  const hierarchy = { children: null, parent: { repositoryFullName: REPO, number: 56 } };
  const child = (labels: Issue["labels"] = []) =>
    makeIssue({ number: 58, labels, hierarchy, body: "## 前提条件\n\n- 先に完了している必要があるIssue・PR: #56\n" });
  const resolve = (issue: Issue, issues: Issue[], pullRequests: IssuePullRequest[] = []) =>
    resolveManualStepPrerequisites(collectPrerequisiteReferences(issue, issues), issues, pullRequests, REPO);

  it("途中PRがmainに入っていれば、親がopenでもそのPRを前提にした子は待たない", () => {
    const issue = makeIssue({ number: 58, body: "## 前提条件\n\n- #60\n" });
    const parent = makeIssue({ number: 56, projectStatus: "Develop" });
    const pullRequest = makePullRequest({ number: 60, state: "closed", merged: true, linkedIssueNumber: 56 });

    expect(resolve(issue, [parent, issue], [{ ...pullRequest, inProduction: true }])[0].satisfied).toBe(true);
    expect(resolve(issue, [parent, issue], [{ ...pullRequest, inProduction: false }])[0].satisfied).toBe(false);
  });

  it.each([
    ["一般のIssue", []],
    ["手作業Issue", [{ name: "71.manual-step", color: "000000" }]],
  ])("%sの子は、親の実装が公開済みなら親を待たない", (_, labels) => {
    const parent = makeIssue({ number: 56, projectStatus: "Develop", releaseLeftover: "interim" });
    const issue = child(labels as Issue["labels"]);

    const [prerequisite] = resolve(issue, [parent, issue]);
    expect(prerequisite.satisfied).toBe(true);
    expect(prerequisite.label).toBe("親の実装は本番へ公開済み");
    expect(computeIssueDependents(parent, [parent, issue])).toEqual([]);
  });

  it("親の実装が未公開なら、これまでどおり待つ", () => {
    const parent = makeIssue({ number: 56, projectStatus: "Develop" });
    const issue = child();

    expect(resolve(issue, [parent, issue])[0].satisfied).toBe(false);
    expect(computeIssueDependents(parent, [parent, issue])).toHaveLength(1);
  });

  it("親でない公開済みの残作業Issueは、これまでどおり待つ", () => {
    const other = makeIssue({ number: 56, projectStatus: "Develop", releaseLeftover: "interim" });
    const issue = { ...child(), hierarchy: undefined };

    expect(resolve(issue, [other, issue])[0].satisfied).toBe(false);
  });
});
