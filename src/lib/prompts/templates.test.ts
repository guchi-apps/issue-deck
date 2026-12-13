import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { buildImplementationPrompt } from "@/lib/prompts/build-implementation-prompt";
import {
  LOCAL_REPO_PR_POLICY_CONF_PATH,
  MANUAL_PR_REPOSITORIES,
  parseManualPrRepositories,
} from "@/lib/prompts/pr-policy";
import { GENERIC_IMPLEMENTATION_AGENT_TEMPLATE } from "@/lib/prompts/templates.generated";

/**
 * 生成物（`templates.generated.ts`）がMarkdownの正とずれていないことを検証する。
 *
 * **本番では生成スクリプトが走らない**（デプロイの成果物に`scripts/prompts/`が入っていない）ため、
 * 生成物をコミットして運ぶ形にしている。ここが唯一の歯止めなので、Markdownを編集したら
 * `node scripts/generate-prompt-templates.mjs`を実行し直す必要がある。
 */
describe("プロンプトテンプレートの生成物", () => {
  it("scripts/prompts/generic-implementation-agent.md と一致する", () => {
    const source = readFileSync(
      join(process.cwd(), "scripts/prompts/generic-implementation-agent.md"),
      "utf8",
    );
    expect(GENERIC_IMPLEMENTATION_AGENT_TEMPLATE).toBe(source);
  });
});

const BASE = {
  repositoryFullName: "guchi-apps/issue-deck",
  issueNumber: 1263,
  title: "「このPC」を撤去する",
  body: "本文です。",
  labels: [{ name: "51.improvement" }],
  comments: [],
};

describe("buildImplementationPrompt", () => {
  it("置換されないプレースホルダを残さない", () => {
    const prompt = buildImplementationPrompt(BASE);
    expect(prompt).not.toMatch(/\{\{[A-Z_]+\}\}/);
  });

  it("Issueの本文・タイトル・番号・リポジトリを埋める", () => {
    const prompt = buildImplementationPrompt(BASE);
    expect(prompt).toContain("本文です。");
    expect(prompt).toContain("「このPC」を撤去する");
    expect(prompt).toContain("#1263");
    expect(prompt).toContain("guchi-apps/issue-deck");
  });

  it("起動しないと決まらない値は指示ではなく用意する旨に差し替える", () => {
    const prompt = buildImplementationPrompt(BASE);
    expect(prompt).toContain("（貼り付け先のセッションで用意してください）");
  });

  it("何が済んでいて何が済んでいないかを冒頭で断る", () => {
    const prompt = buildImplementationPrompt(BASE);
    expect(prompt).toContain("この文面はissue-deckの画面からコピーされたものです。");
    expect(prompt).toContain("worktreeの作成");
  });

  it("本文が空なら「(本文なし)」にする", () => {
    expect(buildImplementationPrompt({ ...BASE, body: "   " })).toContain("(本文なし)");
    expect(buildImplementationPrompt({ ...BASE, body: null })).toContain("(本文なし)");
  });

  it("コメントをランチャーと同じ書式で並べる", () => {
    const prompt = buildImplementationPrompt({
      ...BASE,
      comments: [
        { author: { login: "m-guchi" }, createdAtLabel: "2026-08-14", body: "1件目" },
        { author: { login: "claude" }, createdAtLabel: "2026-08-15", body: "2件目" },
      ],
    });
    expect(prompt).toContain("- m-guchi (2026-08-14):\n1件目");
    expect(prompt).toContain("- claude (2026-08-15):\n2件目");
  });

  it("コメントが無ければ「(コメントなし)」にする", () => {
    expect(buildImplementationPrompt(BASE)).toContain("(コメントなし)");
  });

  it("23.preview-requiredが付いていれば承認ゲートの手順を出す", () => {
    const prompt = buildImplementationPrompt({
      ...BASE,
      labels: [{ name: "23.preview-required" }],
    });
    expect(prompt).toContain("PRを作成する**前**に次の手順");
    expect(prompt).toContain("明示的な承認を得る");
  });

  // #3023: 計画を出さないセッションに計画の書き方・計画レビュー対応を載せない（ランチャーと同じ整理）
  it("21.plan-requiredが無ければ計画系の節を載せない", () => {
    const prompt = buildImplementationPrompt(BASE);
    expect(prompt).not.toContain("計画は要約から書き、30〜40行に収める");
    expect(prompt).not.toContain("計画へのレビュー指摘を受けた場合");
    expect(prompt).not.toContain("wait-plan-review.sh");
    expect(prompt).not.toContain("if:plan-required");
    expect(prompt).toContain("計画の提示は不要です");
  });

  it("21.plan-requiredが付いていれば計画系の節を載せ、条件の印は残さない", () => {
    const prompt = buildImplementationPrompt({
      ...BASE,
      labels: [{ name: "21.plan-required" }],
    });
    expect(prompt).toContain("計画は要約から書き、30〜40行に収める");
    expect(prompt).toContain("計画へのレビュー指摘を受けた場合");
    expect(prompt).toContain("~/apps/issue-deck/scripts/wait-plan-review.sh ");
    expect(prompt).toContain("**Plan modeの`ExitPlanMode`で計画を提示した場合");
    expect(prompt).not.toContain("plan-required -->");
    expect(prompt).not.toMatch(/\{\{[A-Z_]+\}\}/);
  });

  // #3023: 毎回は使わない節は参照文書へ移す。メインPCへ貼られることもあるので、本体チェックアウトが
  // 無くても読める経路（`gh api`）を索引に書く
  it("毎回は使わない節は本文に載せず、参照文書への索引と読み方を載せる", () => {
    const prompt = buildImplementationPrompt(BASE);
    expect(prompt).not.toContain("manual-step-body-template:start");
    expect(prompt).not.toContain("<!-- knowledge-candidate -->");
    expect(prompt).toContain(
      "`~/apps/issue-deck/scripts/prompts/generic-implementation-agent-reference.md`",
    );
    expect(prompt).toContain(
      "repos/guchi-apps/issue-deck/contents/scripts/prompts/generic-implementation-agent-reference.md",
    );
  });

  // #1540: 実装が済んでから見せると、見た目がNGだったときに実装がやり直しになる
  it("25.artifact-requiredが無ければアーティファクトは不要と明記する", () => {
    expect(buildImplementationPrompt(BASE)).toContain("アーティファクトの作成は不要です");
  });

  it("25.artifact-requiredが付いていれば実装着手前の公開と承認を求める", () => {
    const prompt = buildImplementationPrompt({
      ...BASE,
      labels: [{ name: "25.artifact-required" }],
    });
    expect(prompt).toContain("**コードを書き始める前に**");
    expect(prompt).toContain("見た目の承認を得てから実装に入ってください");
    // PR作成前ではないことと、Plan modeとの前後関係を落とさない
    expect(prompt).toContain("**Plan modeに入る前に公開**");
    expect(prompt).toContain("実装後にPR本文へURLを貼る必要はありません");
  });

  // #2110: 手順は#1745でdocs/multi-agent/labels.mdに決まっているが、他リポジトリのworktreeから
  // issue-deckのdocs/は読めない。プロンプトへ写していないと、計画レビューで見た目が変わった
  // 時点で「古いURLの計画を承認させる／Plan modeを抜ける」の二択で止まる
  // #2200: その二択自体を無くし、計画ファイルの中で差し替える手順に置き換えた
  it("計画レビューで見た目が変わったときの差し替え手順を渡す", () => {
    const prompt = buildImplementationPrompt({
      ...BASE,
      labels: [{ name: "25.artifact-required" }, { name: "21.plan-required" }],
    });
    // URLを載せる時点で差し替えがあり得ると断らせる（定型文）
    expect(prompt).toContain("承認後・コードを書く前に同じURLへ差し替えます");
    // 承認前でも計画ファイルの中で差し替えられること（取り込みの合図と書式）
    expect(prompt).toContain("計画ファイルの中で差し替えます");
    expect(prompt).toContain("<!-- artifact: <最初に公開したHTMLファイルの絶対パス> -->");
    expect(prompt).toContain("バッククォート4つ＋`artifact`");
    // 承認後に同じパスで再公開してclaude.ai側も揃える順序
    expect(prompt).toContain("最初と同じファイルパス");
  });

  // #2200: ラベルが無いIssueでも、ユーザーの求めで計画中にアーティファクトを出すことはある
  it("25.artifact-requiredが無くても計画中の差し替え手順に触れる", () => {
    expect(buildImplementationPrompt(BASE)).toContain(
      "計画ファイルの末尾へ`<!-- artifact: <HTMLファイルの絶対パス> -->`",
    );
  });

  // #1632: 見た目の合意はPCだけでは足りず、スマホ幅の崩れは実装後に発覚すると作り直しになる
  // #2460: iPadの幅はPC・スマホのどちらの1枚にも入らないため、3枚目として並べる
  it("ラベルの有無によらずPC・iPad(横)・スマホ(iPhone 15)の3画面を求める", () => {
    for (const labels of [[], [{ name: "25.artifact-required" }]]) {
      const prompt = buildImplementationPrompt({ ...BASE, labels });
      expect(prompt).toContain("iPhone 15 = 幅393px × 高さ852px");
      expect(prompt).toContain("iPad（横向き = 幅1180px × 高さ820px）");
      expect(prompt).toContain("3画面");
    }
  });

  // #2974: 枠を実寸のまま横スクロールに入れると、スマホで開いたときにスマホの枠すら収まらない
  it("ラベルの有無によらず、枠を閲覧幅に合わせて縮小しスマホで読める作りを求める", () => {
    for (const labels of [[], [{ name: "25.artifact-required" }]]) {
      const prompt = buildImplementationPrompt({ ...BASE, labels });
      expect(prompt).toContain("閲覧幅に合わせて`zoom`で縮小");
      expect(prompt).toContain("幅600px以下で1列に積");
    }
    expect(
      buildImplementationPrompt({ ...BASE, labels: [{ name: "25.artifact-required" }] }),
    ).toContain("querySelectorAll('.fit[data-w]')");
  });

  it("ラベルを並べる（無ければ「(なし)」）", () => {
    expect(buildImplementationPrompt({ ...BASE, labels: [] })).toContain("(なし)");
    expect(
      buildImplementationPrompt({
        ...BASE,
        labels: [{ name: "51.improvement" }, { name: "11.local" }],
      }),
    ).toContain("11.local, 51.improvement");
  });
});

// #1741: 共有知識リポジトリ（guchi-apps/docs）を実装対象にする回では、既定の文面
// （「共有知識は読み取り専用」）が指示として自己矛盾する
describe("全アプリ共通の共有知識（#1741）", () => {
  it("通常のリポジトリでは共有知識を読み取り専用として案内する", () => {
    const prompt = buildImplementationPrompt(BASE);
    expect(prompt).toContain("`~/apps/_docs/agent-rules/implementation.md`");
    expect(prompt).toContain("**読み取り専用**として扱い");
    expect(prompt).not.toContain("このリポジトリ自身が全アプリ共通の共有知識リポジトリです");
  });

  it("共有知識リポジトリ自身が対象なら、読み取り専用の案内を出さない", () => {
    const prompt = buildImplementationPrompt({ ...BASE, repositoryFullName: "guchi-apps/docs" });
    expect(prompt).toContain("**このリポジトリ自身が全アプリ共通の共有知識リポジトリです**");
    expect(prompt).not.toContain("**読み取り専用**として扱い");
    // 本体チェックアウトを触らせない禁止事項は、対象がこのリポジトリ自身でも残す
    expect(prompt).toContain("本体チェックアウト");
  });
});

describe("並行状況と親子Issue（#1267）", () => {
  it("親子を渡さなければ「取得していません」と出す（無いのか取っていないのかを区別する）", () => {
    expect(buildImplementationPrompt(BASE)).toContain("（この経路では取得していません）");
  });

  it("親子が空配列なら「ありません」と出す", () => {
    expect(buildImplementationPrompt({ ...BASE, relations: [] })).toContain(
      "(親子関係のあるIssueはありません)",
    );
  });

  it("親と子を並べる", () => {
    const prompt = buildImplementationPrompt({
      ...BASE,
      relations: [
        { number: 1261, title: "親のタイトル", state: "open", relation: "parent" },
        { number: 1268, title: "子のタイトル", state: "closed", relation: "sub" },
      ],
    });
    expect(prompt).toContain("- 親: #1261 親のタイトル（open）");
    expect(prompt).toContain("- 子: #1268 子のタイトル（closed）");
  });

  // ブラウザからはgitもghも叩けない。黙って空にすると「並行しているものは無い」と読まれる
  it("並行状況は取得できない旨と、自分で確認するコマンドを出す", () => {
    const prompt = buildImplementationPrompt(BASE);
    expect(prompt).toContain("並行状況は取得できていません");
    expect(prompt).toContain("gh pr list --repo guchi-apps/issue-deck");
  });

  // #2967: 画像の配信は認証必須になったため、WebFetchではなく鍵付きの取得スクリプトを案内する
  it("画像は取得スクリプトで落としてReadで開くよう促す", () => {
    const prompt = buildImplementationPrompt(BASE);
    expect(prompt).toContain('~/apps/issue-deck/scripts/fetch-issue-images.sh "<画像URL>"');
    expect(prompt).not.toContain("{{ISSUE_DECK_SCRIPTS_DIR}}");
  });

  // #2499: 既定はこれまでどおり「作って引き渡して`11.local`を外す」
  it("一覧に無いリポジトリではPRを作って引き渡す責務を渡す", () => {
    const prompt = buildImplementationPrompt(BASE);
    expect(prompt).toContain("向けPull Requestを作成する");
    expect(prompt).toContain("ローカルでの作業を終える時点で`11.local`を外す");
    expect(prompt).not.toContain("ユーザーから指示されるまで作りません");
  });

  it("手動PRのリポジトリではPRと`11.local`を指示待ちにする", () => {
    const prompt = buildImplementationPrompt({
      ...BASE,
      repositoryFullName: MANUAL_PR_REPOSITORIES[0],
    });
    expect(prompt).toContain("ユーザーから指示されるまで作りません");
    expect(prompt).toContain("**`11.local`もPull Requestを作るまで外しません。**");
    // 畳まれない理由まで渡さないと、外してよいものと読まれる
    expect(prompt).toContain("PRを作らない限り畳まれない");
    // コミットとpushまでは止めない（成果物を手元に残したまま終わらせない）
    expect(prompt).toContain("コミットとpush（`issue-1263`ブランチ）はいつでも行ってよい");
  });
});

/**
 * 一覧を2か所（confとTypeScript）に持たざるを得ないので（`pr-policy.ts`）、
 * **実物のconfと突き合わせて写しが古くなるのを防ぐ**（#2499）。
 * `local-port-bands.test.ts`が実物の対応表を読むのと同じ形。
 */
describe("手動PRのリポジトリ一覧", () => {
  it("実物のconfとTypeScript側の写しが一致する", () => {
    const conf = readFileSync(join(process.cwd(), LOCAL_REPO_PR_POLICY_CONF_PATH), "utf8");
    expect(parseManualPrRepositories(conf)).toEqual([...MANUAL_PR_REPOSITORIES]);
  });

  it("行末コメントの付いた行は読まない（confの書式どおり）", () => {
    expect(parseManualPrRepositories("guchi-apps/foo manual # メモ\n")).toEqual([]);
  });

  it("manual以外のポリシーは手動扱いしない", () => {
    expect(parseManualPrRepositories("guchi-apps/foo auto\n")).toEqual([]);
  });
});
