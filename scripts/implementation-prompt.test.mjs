import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * 実装プロンプトの生成（`scripts/start-issue.sh`・`scripts/generic-start-issue.sh`）が、
 * **エージェントに合った計画の出し方**を書き込むことの確認（#2551・#2590）。
 *
 * Codexには`ExitPlanMode`が無く、計画は`submit-plan.sh`で登録する。ひな形に
 * Claude Code前提の手順（「フックが自動で投稿します／無ければ手で投稿します」）が残っていた
 * ときは、Codexのセッションがそちらに従って計画を`gh issue comment`で自分で投稿し、
 * 画面に承認パネルが出ないまま実装へ進んだ（#2550）。
 *
 * **汎用ランチャー（#1224）も同じ確認を通す**（#2590）。あちらのcwdは他リポジトリのworktreeで、
 * `submit-plan.sh`はそこに無いため、案内するパスは絶対でなければならない。
 *
 * 生成はbashのヒアドキュメントの中にあるので、`# prompt-render:start` /
 * `# prompt-render:end`で囲った範囲を切り出して直接実行する。マーカーを動かしたときは
 * ここが落ちる（黙って素通りしない）。
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const template = path.join(repoRoot, "scripts/prompts/implementation-agent.md");
const genericTemplate = path.join(repoRoot, "scripts/prompts/generic-implementation-agent.md");
const genericReference = path.join(repoRoot, "scripts/prompts/generic-implementation-agent-reference.md");
// 汎用ランチャーが案内する`submit-plan.sh`の在り処（実行時は`LAUNCHER_SCRIPTS_DIR`）
const scriptsDir = "/home/user/apps/issue-deck/scripts";
let workDir;
let renderScript;
let genericRenderScript;
let issueJson;

function extractRenderScript(launcherPath) {
  const launcher = readFileSync(path.join(repoRoot, launcherPath), "utf8").split("\n");
  const start = launcher.findIndex((line) => line.includes("# prompt-render:start"));
  const end = launcher.findIndex((line) => line.includes("# prompt-render:end"));
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  // 切り出すのは `<<'PY'` で始まるヒアドキュメントの中身だけ。**行数で数えない**——
  // 引数が多い呼び出しは`\`で複数行に折り返しているため（scripts/generic-start-issue.sh）
  const bodyStart = launcher.findIndex((line, i) => i > start && line.includes("<<'PY'"));
  expect(bodyStart).toBeGreaterThan(start);
  const bodyEnd = launcher.findIndex((line, i) => i > bodyStart && line === "PY");
  expect(bodyEnd).toBeGreaterThan(bodyStart);
  expect(bodyEnd).toBeLessThan(end);
  return launcher.slice(bodyStart + 1, bodyEnd).join("\n");
}

function writeIssueJson(labels) {
  writeFileSync(
    issueJson,
    JSON.stringify({ number: 2551, title: "テスト", body: "本文", labels: labels.map((name) => ({ name })), comments: [] }),
    "utf8",
  );
}

/** 起動モデル（`ISSUE_DECK_CLAUDE_MODEL`）。既定は空（DeepSeekでない）で、外の環境の値に左右されない */
function renderEnv(model = "") {
  return { ...process.env, ISSUE_DECK_CLAUDE_MODEL: model };
}

function render(agent, labels = ["21.plan-required"], model = "") {
  writeIssueJson(labels);
  return execFileSync(
    "python3",
    [renderScript, issueJson, template, "4552", "", "/tmp/dev.log", "0", "/tmp/wt", "rel", "cw", agent, scriptsDir],
    { cwd: repoRoot, encoding: "utf8", env: renderEnv(model) },
  );
}

function renderGeneric(agent, labels = ["21.plan-required"], model = "") {
  writeIssueJson(labels);
  return execFileSync(
    "python3",
    [
      genericRenderScript,
      issueJson,
      genericTemplate,
      "guchi-apps/research-desk",
      "/tmp/wt",
      "develop",
      "pnpm",
      "pnpm dev",
      "4552",
      "rel",
      "cw",
      "/tmp/_docs",
      "0",
      "auto",
      agent,
      scriptsDir,
    ],
    { cwd: repoRoot, encoding: "utf8", env: renderEnv(model) },
  );
}

beforeAll(() => {
  workDir = mkdtempSync(path.join(tmpdir(), "impl-prompt-"));
  renderScript = path.join(workDir, "render.py");
  genericRenderScript = path.join(workDir, "render-generic.py");
  issueJson = path.join(workDir, "issue.json");
  writeFileSync(renderScript, extractRenderScript("scripts/start-issue.sh"), "utf8");
  writeFileSync(
    genericRenderScript,
    extractRenderScript("scripts/generic-start-issue.sh"),
    "utf8",
  );
});

afterAll(() => {
  rmSync(workDir, { recursive: true, force: true });
});

describe("実装プロンプトの生成", () => {
  // #2974: 枠を実寸のまま横スクロールに入れると、スマホで開いたときにスマホの枠すら収まらない。
  // 3か所（TS・start-issue.sh・generic-start-issue.sh）のうちシェル2本の写し漏れをここで拾う
  it("ラベルの有無によらず、枠を閲覧幅に合わせて縮小しスマホで読める作りを求める", () => {
    for (const labels of [[], ["25.artifact-required"]]) {
      for (const prompt of [render("claude", labels), renderGeneric("claude", labels)]) {
        expect(prompt).toContain("閲覧幅に合わせて`zoom`で縮小");
        expect(prompt).toContain("幅600px以下で1列に積");
      }
    }
    for (const prompt of [
      render("claude", ["25.artifact-required"]),
      renderGeneric("claude", ["25.artifact-required"]),
    ]) {
      expect(prompt).toContain("querySelectorAll('.fit[data-w]')");
    }
  });

  // #5237: claude.aiのアーティファクトは上限に掛かったため、Claude Code・CodexともIssueDeckへ直接登録する
  it("エージェント・ラベルによらず、見た目案はissue-artifact.shで登録しclaude.aiへ公開しないよう書く", () => {
    for (const agent of ["claude", "codex"]) {
      for (const labels of [[], ["25.artifact-required"]]) {
        for (const prompt of [render(agent, labels), renderGeneric(agent, labels)]) {
          expect(prompt).toContain(`\`${scriptsDir}/lib/issue-artifact.sh <HTMLファイル>\``);
          expect(prompt).toContain("#5237");
          expect(prompt).not.toContain("codex-artifact.sh");
          expect(prompt).not.toContain("`file_path`に指定して公開");
        }
      }
    }
  });

  it("Codexでは計画を`submit-plan.sh`で出すよう書く", () => {
    const prompt = render("codex");
    expect(prompt).toContain(`\`${scriptsDir}/submit-plan.sh <計画ファイル>\`を実行してください`);
    expect(prompt).toContain("**計画を`gh issue comment`で自分で投稿しないでください**");
    // Plan modeを前提にした手順が残っていると、そちらに従って手で投稿されてしまう
    expect(prompt).not.toContain("実装前にPlan modeで");
    expect(prompt).not.toContain("Plan modeの`ExitPlanMode`で計画を提示した場合");
  });

  it("Codexでは確認を`submit-question.sh`で画面へ出すよう書く", () => {
    const supplement = readFileSync(
      path.join(repoRoot, "scripts/prompts/codex-supplement.md"),
      "utf8",
    );
    expect(supplement).toContain(
      "`{{ISSUE_DECK_SCRIPTS_DIR}}/submit-question.sh <質問JSONファイル>`を実行してください",
    );
    // #3218: Codexは30秒でシェルを打ち切ってターンを終えるため、回答を待てない。
    // 登録だけして返り、回答は新しいターンとして届く
    expect(supplement).toContain("計画と同じく回答は待たず、登録できた時点で`0`で返ります");
    expect(supplement).toContain("最新のコメントに\n  ある回答を読んでから続けます");
    expect(supplement).not.toContain("標準出力のanswers JSON");
    expect(supplement).not.toContain("確認が必要なときは端末で質問し");
  });

  it("Codexでは古いPlan mode・手動コメント投稿の指示を明示的に無効にする", () => {
    const supplement = readFileSync(
      path.join(repoRoot, "scripts/prompts/codex-supplement.md"),
      "utf8",
    );
    expect(supplement).toContain("「計画を`gh issue comment`で手動投稿する」という指示は実行しないでください");
    expect(supplement).toContain("DeskMiniのセッションへ届きません");
    expect(supplement).toContain(
      "**必ず**`{{ISSUE_DECK_SCRIPTS_DIR}}/submit-plan.sh <計画ファイル>`を実行してください",
    );
  });

  it("読み替えは`submit-*.sh`を相対パスで案内しない（#2590）", () => {
    // 汎用ランチャーで起こすセッションのcwdは他リポジトリのworktreeで、そこには
    // issue-deckの`scripts/`が無い。相対で書くと必ず外れる
    const supplement = readFileSync(
      path.join(repoRoot, "scripts/prompts/codex-supplement.md"),
      "utf8",
    );
    expect(supplement).not.toContain("`scripts/submit-plan.sh");
    expect(supplement).not.toContain("`scripts/submit-question.sh");
  });

  it("Claude Codeでは質問送信コマンドを案内しない", () => {
    expect(render("claude")).not.toContain("submit-question.sh");
  });

  it("Claude Codeでは従来どおりPlan modeで出すよう書く", () => {
    const prompt = render("claude");
    expect(prompt).toContain("実装前にPlan modeで");
    expect(prompt).toContain("Plan modeの`ExitPlanMode`で計画を提示した場合");
    expect(prompt).not.toContain("submit-plan.sh");
  });

  // #6313: DeepSeekは許可規則に無い形が承認待ちになるので、当たる呼び方を書く
  it("DeepSeekのときだけ、許可規則に当たる呼び方を書く", () => {
    for (const renderPrompt of [render, renderGeneric]) {
      const prompt = renderPrompt("claude", [], "deepseek-flash");
      expect(prompt).toContain("`git add -- <パス>`");
      expect(prompt).toContain("-F - <<'EOF'");
      expect(renderPrompt("claude", [])).not.toContain("`git add -- <パス>`");
    }
  });

  // #6317: 計画モードに入ると`dontAsk`が置き換わり承認待ちになるので、DeepSeekはPlan modeを使わない
  it("DeepSeekでは計画をPlan modeでなく`submit-plan.sh`の標準入力で出すよう書く", () => {
    for (const renderPrompt of [render, renderGeneric]) {
      const prompt = renderPrompt("claude", ["21.plan-required"], "deepseek-flash");
      expect(prompt).toContain(`${scriptsDir}/submit-plan.sh - <<'EOF'`);
      expect(prompt).toContain("submit-plan.sh --wait <ID>");
      expect(prompt).toContain("**Plan modeを使わずに**");
      expect(prompt).not.toContain("実装前にPlan modeで");
      expect(prompt).not.toContain("Plan modeの`ExitPlanMode`で計画を提示した場合");
      expect(prompt).not.toMatch(/\{\{[A-Z_]+\}\}/);
      // 計画が要らないIssueでは案内しない
      expect(renderPrompt("claude", [], "deepseek-flash")).not.toContain("submit-plan.sh");
    }
  });

  it("どちらのエージェントでも未置換のプレースホルダを残さない", () => {
    for (const agent of ["claude", "codex"]) {
      expect(render(agent)).not.toMatch(/\{\{[A-Z_]+\}\}/);
    }
  });

  // #3021: 計画を出さないセッションに計画の書き方・計画レビュー対応を載せない
  // #5847: 見出し入りの本文を`--body`へ直書きすると`gh pr create`の許可規則が当たらない
  it("PR本文とコメントを`--body-file -`のヒアドキュメントで渡すよう書く", () => {
    const prompt = render("claude");
    expect(prompt).toContain('gh pr create --base <ベース> --head issue-2551 --title "<タイトル>" --body-file - <<\'EOF\'');
    expect(prompt).toContain("gh issue comment 2551 --body-file - <<'EOF'");
  });

  it("`21.plan-required`が無ければ計画系の節とwait-plan-review.shを載せない", () => {
    for (const agent of ["claude", "codex"]) {
      const prompt = render(agent, []);
      expect(prompt).not.toContain("計画は要約から書き、30〜40行に収める");
      expect(prompt).not.toContain("計画へのレビュー指摘を受けた場合");
      expect(prompt).not.toContain("wait-plan-review.sh");
      expect(prompt).not.toContain("if:plan-required");
      expect(prompt).toContain("計画の提示は不要です");
      expect(prompt).not.toMatch(/\{\{[A-Z_]+\}\}/);
    }
  });

  it("`21.plan-required`があれば計画系の節を載せ、条件の印は残さない", () => {
    const prompt = render("claude");
    expect(prompt).toContain("計画は要約から書き、30〜40行に収める");
    expect(prompt).toContain("計画へのレビュー指摘を受けた場合");
    expect(prompt).toContain("scripts/wait-plan-review.sh 2551");
    expect(prompt).not.toContain("plan-required -->");
  });

  // #3021の計画レビュー: 節を移したり統合したりしたときに、名指しした参照先が宙に浮かないこと
  it("「後述の『…』」で名指しした節が本文に見出しとして存在する", () => {
    for (const agent of ["claude", "codex"]) {
      for (const labels of [["21.plan-required"], ["21.plan-required", "25.artifact-required"], []]) {
        const prompt = render(agent, labels);
        for (const [, name] of prompt.matchAll(/後述の「([^」]+)」/g)) {
          expect(prompt).toMatch(new RegExp(`^#{2,3} ${name}$`, "m"));
        }
      }
    }
  });

  // #3021: 毎回は使わない節は参照文書へ移し、索引から辿れるようにする
  it("手作業Issueの雛形は本文に載せず、参照文書への索引を載せる", () => {
    const prompt = render("claude", []);
    expect(prompt).not.toContain("manual-step-body-template:start");
    expect(prompt).toContain("docs/multi-agent/implementation-agent-reference.md");
    const reference = readFileSync(
      path.join(repoRoot, "docs/multi-agent/implementation-agent-reference.md"),
      "utf8",
    );
    for (const heading of [
      "## 実装後にユーザーの手作業が残る場合",
      "## ユーザー自身にコマンドを実行してもらう場合",
      "## 実装中に得た知見の記録",
      "## 全アプリ共通の共有知識",
    ]) {
      expect(reference).toContain(heading);
      expect(prompt).toContain(`「${heading.slice(3)}」`);
    }
  });
});

describe("汎用ランチャーの実装プロンプトの生成（#2590）", () => {
  // #5847: 見出し入りの本文を`--body`へ直書きすると`gh pr create`の許可規則が当たらない
  it("PR本文とコメントを`--body-file -`のヒアドキュメントで渡すよう書く", () => {
    const prompt = renderGeneric("claude");
    expect(prompt).toContain("--body-file - <<'EOF'");
    expect(prompt).toContain("--repo guchi-apps/research-desk --body-file - <<'EOF'");
  });

  it("Codexでは計画を`submit-plan.sh`の絶対パスで出すよう書く", () => {
    const prompt = renderGeneric("codex");
    expect(prompt).toContain(`\`${scriptsDir}/submit-plan.sh <計画ファイル>\`を実行してください`);
    expect(prompt).toContain("**計画を`gh issue comment`で自分で投稿しないでください**");
    expect(prompt).not.toContain("実装前にPlan modeで");
    expect(prompt).not.toContain("Plan modeの`ExitPlanMode`で計画を提示した場合");
    // cwdは対象リポジトリのworktreeなので、相対では届かない
    expect(prompt).not.toContain("`scripts/submit-plan.sh");
  });

  it("Claude Codeでは従来どおりPlan modeで出すよう書く", () => {
    const prompt = renderGeneric("claude");
    expect(prompt).toContain("実装前にPlan modeで");
    expect(prompt).toContain("Plan modeの`ExitPlanMode`で計画を提示した場合");
    expect(prompt).not.toContain("submit-plan.sh");
  });

  it("どちらのエージェントでも未置換のプレースホルダを残さない", () => {
    for (const agent of ["claude", "codex"]) {
      expect(renderGeneric(agent)).not.toMatch(/\{\{[A-Z_]+\}\}/);
    }
  });

  // #3023: 計画を出さないセッションに計画の書き方・計画レビュー対応を載せない
  it("`21.plan-required`が無ければ計画系の節と計画レビュー待ちを載せない", () => {
    for (const agent of ["claude", "codex"]) {
      const prompt = renderGeneric(agent, []);
      expect(prompt).not.toContain("計画は要約から書き、30〜40行に収める");
      expect(prompt).not.toContain("計画へのレビュー指摘を受けた場合");
      expect(prompt).not.toContain("wait-plan-review.sh");
      expect(prompt).not.toContain("if:plan-required");
      expect(prompt).toContain("計画の提示は不要です");
      expect(prompt).not.toMatch(/\{\{[A-Z_]+\}\}/);
    }
  });

  it("`21.plan-required`があれば計画系の節を載せ、条件の印は残さない", () => {
    for (const agent of ["claude", "codex"]) {
      const prompt = renderGeneric(agent);
      expect(prompt).toContain("計画は要約から書き、30〜40行に収める");
      expect(prompt).toContain("計画へのレビュー指摘を受けた場合");
      // #6313: ループと`$(…)`は許可規則に当たらないので、1コマンドで待たせる
      expect(prompt).toContain(`\n${scriptsDir}/wait-plan-review.sh 2551 --repo guchi-apps/research-desk\n`);
      expect(prompt).not.toContain("plan-required -->");
    }
    // 計画コメントの注記は箇条書きではなく段落として続く
    expect(renderGeneric("claude")).toMatch(/\n\*\*Plan modeの`ExitPlanMode`で計画を提示した場合/);
  });

  // #3023: 毎回は使わない節は参照文書へ移し、cwdが他リポジトリでも届く絶対パスで索引を載せる
  it("手作業Issueの雛形などは本文に載せず、参照文書への絶対パスの索引を載せる", () => {
    const prompt = renderGeneric("claude", []);
    expect(prompt).not.toContain("manual-step-body-template:start");
    expect(prompt).not.toContain("<!-- knowledge-candidate -->");
    expect(prompt).toContain(`\`${scriptsDir}/prompts/generic-implementation-agent-reference.md\``);
    // 本体チェックアウトが無い・古いPCでも読める経路
    expect(prompt).toContain("repos/guchi-apps/issue-deck/contents/scripts/prompts/generic-implementation-agent-reference.md");
    const reference = readFileSync(genericReference, "utf8");
    for (const heading of [
      "## 実装後にユーザーの手作業が残る場合",
      "## ユーザー自身にコマンドを実行してもらう場合",
      "## 実装中に得た知見の記録",
      "## 調査は往復を減らす形で行う",
    ]) {
      expect(reference).toContain(heading);
      expect(prompt).toContain(`「${heading.slice(3)}」`);
    }
  });

  // #6289: DeepSeekのセッションには、非公開の情報（添付画像・共有知識）を読むよう促す節を渡さない
  it("DeepSeekのときは非公開の情報を読む節を外し、読まないよう明示する", () => {
    for (const prompt of [
      render("claude", [], "deepseek-v4-pro"),
      renderGeneric("claude", [], "deepseek-v4-pro"),
    ]) {
      expect(prompt).not.toContain("fetch-issue-images.sh");
      expect(prompt).not.toContain("### 本文・コメントに画像が貼られている場合");
      expect(prompt).not.toContain("全アプリ共通の共有知識（`~/apps/_docs`）を参照したい");
      expect(prompt).not.toContain("## 全アプリ共通の共有知識");
      expect(prompt).not.toContain("/tmp/_docs");
      expect(prompt).not.toContain("private-context");
      expect(prompt).toContain("## DeepSeekのセッションについて");
    }
  });

  it("DeepSeekでないときは節を残し、印の行だけを消す", () => {
    for (const prompt of [render("claude", []), renderGeneric("claude", [])]) {
      expect(prompt).toContain("fetch-issue-images.sh");
      expect(prompt).not.toContain("private-context");
      expect(prompt).not.toContain("## DeepSeekのセッションについて");
    }
    expect(render("claude", [])).toContain("~/apps/_docs");
    expect(renderGeneric("claude", [])).toContain("## 全アプリ共通の共有知識");
  });

  // 参照文書は描画されずそのまま読まれるので、プレースホルダを残すと指示として読めてしまう
  it("参照文書は描画されないので、プレースホルダを残さない", () => {
    const reference = readFileSync(genericReference, "utf8");
    expect(reference).not.toMatch(/\{\{[A-Z_]+\}\}/);
    expect(reference).toContain("<!-- manual-step-body-template:start -->");
    expect(reference).toContain("<!-- manual-step-body-template:end -->");
  });

  // 同期コピーは`git archive ... scripts`で取り出す（scripts/lib/launcher-scripts-sync.sh）。
  // scripts/の外に置くと、cwdが他リポジトリのセッションからは届かない
  it("参照文書はランチャーの同期コピーに含まれる`scripts/prompts/`の下にある", () => {
    expect(path.relative(path.join(repoRoot, "scripts"), genericReference)).toBe(
      "prompts/generic-implementation-agent-reference.md",
    );
  });
});

describe("汎用ランチャーがセッションへ渡す環境変数", () => {
  it("開発サーバーを起動しなくても、起こし方の案内に使うコマンドを渡す（#6405）", () => {
    const launcher = readFileSync(path.join(repoRoot, "scripts/generic-start-issue.sh"), "utf8");
    const fn = /^build_env_prefix\(\) \{\n[\s\S]*?^\}$/m.exec(launcher)?.[0];
    expect(fn).toBeDefined();
    const prefix = execFileSync(
      "bash",
      ["-c", `${fn}\nWORKTREE_BASE=/tmp/w DEV_COMMAND="npm run dev" LAUNCHER_SCRIPTS_SHA=""\nbuild_env_prefix`],
      { encoding: "utf8" },
    );
    const output = execFileSync("bash", ["-c", `${prefix} printf '%s' "$ISSUE_DECK_DEV_COMMAND"`], { encoding: "utf8" });
    expect(output).toBe("npm run dev");
  });
});

describe("繰り返す失敗と小さな変更の指示（#6739）", () => {
  const section = (file) => /^## 繰り返す失敗と小さな変更\n[\s\S]*?(?=^(?:## |<!-- ))/m.exec(readFileSync(file, "utf8"))?.[0];

  it("2つの実装プロンプトに同じ文面がある（片方だけを直さない）", () => {
    expect(section(template)).toContain("型・Lint・テストで防げないか");
    expect(section(template)).toContain("安全だと言える根拠を1つ挙げる");
    expect(section(genericTemplate)).toBe(section(template));
  });
});
