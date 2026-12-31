import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const prompt = readFileSync(path.join(repoRoot, "scripts/prompts/manual-step-agent.md"), "utf8");
const genericPrompt = readFileSync(
  path.join(repoRoot, "scripts/prompts/generic-implementation-agent.md"),
  "utf8",
);

describe("手作業セッションの自律実行プロンプト（#3870）", () => {
  it("本文に無い安全な作業も、目的達成のために自動で進める", () => {
    expect(prompt).toContain("本文にコマンドや詳細な手順が無くても");
    expect(prompt).toContain("本文に無いコマンドであること、本文の手順が曖昧であること、単に終了コードが0以外であることは、確認待ちにする理由ではありません");
    expect(prompt).toContain("本文に有無にかかわらず");
  });

  it("秘密値・本人操作・未確定の不可逆な変更は引き続き質問へ戻す", () => {
    expect(prompt).toContain("ユーザー本人の操作・秘密値・対話認証が必要なとき");
    expect(prompt).toContain("外部状態を大きく変える判断が未確定なとき");
  });

  it("完了は検証結果だけで判定し、確認質問も自己申告も使わない（#4315）", () => {
    expect(prompt).toContain("<!-- issue-deck:manual-step-investigation -->");
    expect(prompt).toContain("<!-- issue-deck:manual-step-verification -->");
    expect(prompt).toContain("すべて終了コード0のときだけ");
    expect(prompt).toContain("1つでも失敗した・権限が足りない・確認自体ができないときはクローズしません");
    expect(prompt).not.toContain("クローズだけは自動で決めません");
    expect(prompt).not.toContain("完了としてクローズする」「画面からクローズする");
  });

  it("全ホスト対象は、全ホストの確認が揃うまでクローズしない（#5588）", () => {
    expect(prompt).toContain("既知の全ホスト");
    expect(prompt).toContain("`gh issue close`を実行しません");
    expect(prompt).toContain("再開条件");
  });

  it("VPSでは所有者を確認し、cd && …とユーザー切り替えを1行に含める（#4315）", () => {
    expect(prompt).toContain("対象サービス・ファイルの所有者と実行環境を先に確認します");
    expect(prompt).toContain("`cd … && …`から始めます");
    expect(prompt).toContain("別ユーザーのPM2を誤って起動しない");
  });
});

describe("指示ファイルへ埋め込むコメント", () => {
  it("オーナー・メンバー・自分のアプリのbot以外の投稿を入れない", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "manual-step-comments-"));
    const comment = (login, author_association, body) => ({ user: { login }, author_association, body });
    const issue = { number: 12, title: "確認", body: "本文", labels: [{ name: "71.manual-step" }] };
    // `--paginate`のページ区切りも再現する
    const pages = [
      [comment("owner-user", "OWNER", "採用-owner"), comment("stranger", "NONE", "除外-none")],
      [
        comment("member-user", "MEMBER", "採用-member"),
        comment("issue-deck[bot]", "NONE", "採用-bot"),
        comment("other[bot]", "NONE", "除外-bot"),
        comment("helper", "COLLABORATOR", "除外-collaborator"),
        comment("past", "CONTRIBUTOR", "除外-contributor"),
      ],
    ];
    writeFileSync(path.join(dir, "issue.json"), JSON.stringify(issue));
    writeFileSync(path.join(dir, "comments.json"), pages.map((page) => JSON.stringify(page)).join("\n"));
    writeFileSync(
      path.join(dir, "gh"),
      `#!/usr/bin/env bash\nif [[ "$1" == api ]]; then cat '${dir}/comments.json'; else cat '${dir}/issue.json'; fi\n`,
      { mode: 0o755 },
    );
    try {
      execFileSync(
        "bash",
        [path.join(repoRoot, "scripts/start-manual-step-session.sh"), "--prepare-only", "example", "sample", "12"],
        {
          env: {
            PATH: `${dir}:${process.env.PATH}`,
            HOME: dir,
            ISSUE_DECK_MANUAL_STEP_BASE: path.join(dir, "base"),
            ISSUE_DECK_SKIP_SCRIPTS_SYNC_CHECK: "1",
          },
          stdio: "pipe",
        },
      );
      const generated = readFileSync(path.join(dir, "base/.prompts/sample-12.md"), "utf8");
      for (const body of ["採用-owner", "採用-member", "採用-bot"]) expect(generated).toContain(body);
      expect(generated).not.toContain("除外-");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("コマンドの承認（#6678）", () => {
  it("起動は承認ではなく、却下された操作を別の書き方で試さない", () => {
    expect(prompt).toContain("**起動されたことは、変更する操作の承認ではありません。**");
    expect(prompt).toContain("却下・期限切れになった操作を、別の書き方・別のツール・サブエージェントで試しません");
    expect(prompt).not.toContain("「セッションを起動」を押した時点で");
  });

  it("ランチャーが差し込む置き場所だけを使う", () => {
    const launcher = readFileSync(path.join(repoRoot, "scripts/start-manual-step-session.sh"), "utf8");
    for (const [placeholder] of prompt.matchAll(/\{\{[A-Z_]+\}\}/g)) {
      expect(launcher).toContain(placeholder);
    }
  });
});

describe("公開とcloseの待ち合い（guchi-apps/aide#993）", () => {
  it("closeを待つ側の後にしか確かめられない条件は、確認なしで分けてからcloseする", () => {
    expect(prompt).toContain("このIssueのcloseを待つ側の後にしか確かめられない条件は、分けてからcloseする");
    expect(prompt).toContain("**ユーザーに確認せずに**");
    expect(prompt).toContain("移した条件は「未実施（#番号へ移動）」");
    expect(prompt).toContain("失敗した確認・権限不足・オフラインのホスト");
  });

  it("公開の自動修正は、公開後の確認を公開前の手作業に入れない", () => {
    const runner = readFileSync(path.join(repoRoot, "scripts/run-release-fix.sh"), "utf8");
    expect(runner).toContain("その確認は postRelease へ分けて書く");
  });
});

describe("実行手段の選択と本人操作の依頼（#4522）", () => {
  // 手作業・汎用の両プロンプトが同じ判断規約を持つ（Claude/Codex双方で共通）
  const rules = [
    "「ブラウザ操作だから本人」と一律に止めない",
    "能力は実測で確かめる",
    "能力不足を具体的に報告する",
    "本人認証（ログイン・MFA・CAPTCHA）・物理操作・不足権限・未承認の重要判断",
    "「本人操作待ち」「未対応ツール」「権限不足」「実行失敗」「依存待ち」「外部反映待ち」",
    "同じ変更を二重に実行しない",
    "終了コード0だけで、ブラウザでの設定成立・実データ移行・目的達成を断定しない",
    "秘密値・ブラウザの認証情報",
  ];

  it.each(rules)("両プロンプトに規約が入っている: %s", (rule) => {
    expect(prompt).toContain(rule);
    expect(genericPrompt).toContain(rule);
  });

  it("手作業プロンプトはホスト能力の実測表と完了条件ごとの記録書式を持つ", () => {
    expect(prompt).toContain("{{HOST_CAPABILITIES}}");
    expect(prompt).toContain("### 実行能力");
    expect(prompt).toContain("条件: <内容> / 結果: <達成|未達> / 確認: <時刻> / 根拠:");
  });
});
