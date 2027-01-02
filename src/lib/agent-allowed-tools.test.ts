import { execFileSync } from "node:child_process";
import path from "node:path";

import { describe, expect, it } from "vitest";

/**
 * auto modeのローカルセッションへ渡す許可規則（`scripts/lib/agent-allowed-tools.sh`・#2762）の
 * テスト。**シェルをそのまま起こして叩く**（`src/lib/prompts/kickoff-prompt.test.ts`と同じ形）。
 *
 * ここで一番効くのは**「入れてはいけないものが入っていないか」**の検知。許可規則は
 * auto modeのクラシファイアより先に評価されるため、ここへ書き込み系のコマンドを1行足すと、
 * issue-deckの後段の防御（Pull Request必須・`claude-review-develop.yml`のレビュー・
 * 自動マージ不可カテゴリ）より手前で無条件に通ってしまう。**足したことに気付かないまま
 * 増えていくのがいちばん危ない**ので、禁止側をテストで固定する。
 */
const SCRIPT_PATH = path.resolve(__dirname, "../../scripts/lib/agent-allowed-tools.sh");

function allowedTools(...extraReadPaths: string[]): string {
  return execFileSync(
    "bash",
    // `bash -c <本文> <$0> <$1…>`。スクリプトのパスは`$0`に入るので、`"$@"`はそのまま
    // 追加の絶対パスだけを指す（`shift`は要らない）。
    ["-c", 'source "$0"; agent_allowed_tools "$@"', SCRIPT_PATH, ...extraReadPaths],
    { encoding: "utf-8" },
  );
}

const rules = allowedTools().split(",");

describe("agent_allowed_tools", () => {
  it("セッションが必ず使う定型コマンドを許可する", () => {
    // 起票とコメント（#2017・#1486・#2009・#1119）。拒否されると記録が残らないまま作業が進む。
    expect(rules).toContain("Bash(gh issue create:*)");
    expect(rules).toContain("Bash(gh issue comment:*)");
    // Issue・PRの読み取り。#2762で「セッション開始直後から承認待ちになる」と報告された側。
    expect(rules).toContain("Bash(gh issue view:*)");
    expect(rules).toContain("Bash(git log:*)");
    expect(rules).toContain("Bash(git diff:*)");
    // PR前に必ず走らせる検証。
    expect(rules).toContain("Bash(pnpm lint:*)");
    expect(rules).toContain("Bash(pnpm test:*)");
    expect(rules).toContain("Bash(pnpm build:*)");
    expect(rules).toContain("Bash(pnpm exec vitest:*)");
    expect(rules).toContain("Bash(pnpm exec tsc:*)");
    expect(rules).toContain("Bash(pnpm exec eslint:*)");
    expect(rules).toContain("Bash(pnpm exec prisma generate:*)");
    expect(rules).toContain("Bash(npx tsc:*)");
    expect(rules).toContain("Bash(npx prisma generate:*)");
  });

  it("書き込み・破壊・本番へ出るコマンドは許可しない", () => {
    // ここに挙げたものが規則へ入った時点で落とす。**前方一致で当たるため、
    // `Bash(git:*)`のような広い規則も`git push`を通してしまう。**
    const forbidden = [
      "git push",
      "git commit",
      "git merge",
      "git reset",
      "git checkout",
      "git branch",
      "gh pr create",
      "gh pr merge",
      "gh issue edit",
      "gh issue close",
      "gh workflow run",
      "gh api",
      "gh secret",
      "rm",
      "sudo",
      "ssh",
      "op",
      "sed",
      "cat",
      "tee",
      "curl",
      "pkill",
      "killall",
      "file",
      "prisma db",
      "prisma migrate",
      "npx prisma db",
      "pnpm exec prisma db",
    ];
    for (const command of forbidden) {
      const matched = rules.filter((rule) => {
        const inner = rule.replace(/^Bash\(/, "").replace(/:\*\)$/, "");
        // 規則は前方一致。`git`という規則は`git push`にも当たる。
        return command === inner || command.startsWith(`${inner} `);
      });
      expect(matched, `${command} を通す規則がある: ${matched.join(", ")}`).toEqual([]);
    }
  });

  it("すべてBash(...:*)の形で、すべてを通す規則を含まない", () => {
    for (const rule of rules) {
      expect(rule).toMatch(/^Bash\([^()*]+:\*\)$/);
    }
    // `Bash`単体・`Bash(*)`はBashコマンド全体を無条件に通す。
    expect(rules).not.toContain("Bash");
    expect(rules).not.toContain("Bash(*)");
  });

  it("重複が無い", () => {
    expect(new Set(rules).size).toBe(rules.length);
  });

  describe("起動時に読むworktree外のファイル（#2778）", () => {
    it("渡した絶対パスをRead規則として足す", () => {
      const withFiles = allowedTools(
        "/home/guchi/apps/issue-deck-worktrees/.prompts/issue-2778.md",
        "/home/guchi/apps/issue-deck-worktrees/.dev-servers/issue-2778.log",
      ).split(",");

      // **スラッシュ2つで始める。** 1つだと設定ファイルからの相対として扱われ、規則が当たらない
      // （`--permission-mode default`で実測）。
      expect(withFiles).toContain(
        "Read(//home/guchi/apps/issue-deck-worktrees/.prompts/issue-2778.md)",
      );
      expect(withFiles).toContain(
        "Read(//home/guchi/apps/issue-deck-worktrees/.dev-servers/issue-2778.log)",
      );
      // 既存の規則は消えない（追加であって置き換えではない）。
      expect(withFiles).toEqual(expect.arrayContaining(rules));
    });

    it("ファイルとして渡したRead規則は1ファイルずつで、グロブを含まない", () => {
      // **末尾`/`で明示しない限り、`Read(//…/**)`のようなディレクトリごとの許可にしない。**
      // 他Issueの指示ファイルまで開くことになる。`Bash`側で`*`を禁じているのと同じ理由で、
      // こちらも形で固定する。
      const withFiles = allowedTools(
        "/home/guchi/apps/issue-deck-worktrees/.prompts/issue-2778.md",
      ).split(",");
      for (const rule of withFiles.filter((r) => r.startsWith("Read("))) {
        expect(rule).toMatch(/^Read\(\/\/[^()*]+\)$/);
      }
    });

    it("末尾が/のパスはディレクトリとして中を丸ごと許可する（#3039）", () => {
      // 添付画像の保存先（`fetch-issue-images.sh`）。ファイル名が起動時に決まらない。
      const withDir = allowedTools("/tmp/issue-deck-images/").split(",");
      expect(withDir).toContain("Read(//tmp/issue-deck-images/**)");
      expect(withDir).toEqual(expect.arrayContaining(rules));
      // 末尾の`/`が重なっていても1つにまとめる。
      expect(allowedTools("/tmp/issue-deck-images//").split(",")).toContain(
        "Read(//tmp/issue-deck-images/**)",
      );
    });

    it("ルートそのものをディレクトリとして渡しても許可しない", () => {
      // `Read(///**)`はファイルシステム全体を通してしまう。
      expect(allowedTools("/").split(",")).toEqual(rules);
      expect(allowedTools("//").split(",")).toEqual(rules);
    });

    it("ファイルを渡さなければRead規則は増えない", () => {
      expect(rules.filter((rule) => rule.startsWith("Read("))).toEqual([]);
    });

    it("規則として当たらないパス・区切りを壊すパス・広すぎるパスは落とす", () => {
      // 相対パスは設定ファイルからの相対になり、意図した場所に当たらない。空白とカンマは
      // `--allowedTools`の区切り（"Comma or space-separated list"）なので1つの規則が割れる。
      // `*`はグロブとして解釈され、渡した1ファイルより広い範囲を通す。
      const dropped = allowedTools(
        ".prompts/issue-2778.md",
        "/tmp/a,b/issue-2778.md",
        "/tmp/a b/issue-2778.md",
        "/tmp/issue-*.md",
        "tmp/issue-deck-images/",
        "/tmp/a b/issue-deck-images/",
      ).split(",");
      expect(dropped).toEqual(rules);
    });
  });

  describe("PRを自動で作る実装セッションだけの規則（#5082）", () => {
    function prAllowedTools(...args: string[]): string[] {
      return execFileSync(
        "bash",
        ["-c", 'set -u; source "$0"; agent_pr_allowed_tools "$@"', SCRIPT_PATH, ...args],
        { encoding: "utf-8" },
      ).split(",");
    }

    const prRules = prAllowedTools(
      "guchi-apps/vps",
      "/home/guchi/apps/issue-deck/scripts",
      "319",
    );

    it("指示ファイルが求めるPR作成と、範囲を絞ったsecretの同期を許可する", () => {
      expect(prRules).toEqual([
        "Bash(gh pr create:*)",
        "Bash(.github/scripts/sync-github-secrets.sh --only:*)",
        "Bash(scripts/sync-github-secrets.sh --only:*)",
        "Bash(scripts/provision-secret.sh --repo guchi-apps/vps:*)",
        "Bash(scripts/request-secret-input.sh --repo guchi-apps/vps:*)",
        "Bash(/home/guchi/apps/issue-deck/scripts/provision-secret.sh --repo guchi-apps/vps:*)",
        "Bash(/home/guchi/apps/issue-deck/scripts/request-secret-input.sh --repo guchi-apps/vps:*)",
        "Bash(gh issue edit 319 --remove-label 11.local)",
        "Bash(gh issue edit 319 --repo guchi-apps/vps --remove-label 11.local)",
      ]);
    });

    it("11.localの解除は担当Issueの1コマンドだけを完全一致で許可する（#5117）", () => {
      const labelRules = prRules.filter((rule) => rule.startsWith("Bash(gh issue edit"));
      // 前方一致（`:*`）にすると、後ろに`--add-label`などを足したコマンドまで通る。
      for (const rule of labelRules) {
        expect(rule.endsWith(":*)")).toBe(false);
      }
    });

    it("基本の規則には入らない（レビュー・統合セッションへは渡らない）", () => {
      for (const rule of prRules) {
        expect(rules).not.toContain(rule);
      }
    });

    it("マージ・push・キーを絞らない同期・他リポジトリのsecretは通さない", () => {
      const forbidden = [
        "gh pr merge",
        "git push",
        "gh secret set FOO",
        "scripts/sync-github-secrets.sh",
        ".github/scripts/sync-github-secrets.sh --dry-run",
        "scripts/provision-secret.sh --repo guchi-apps/issue-deck --key FOO",
        "/home/guchi/apps/issue-deck/scripts/provision-secret.sh --repo guchi-apps/aide --key FOO",
        "scripts/request-secret-input.sh --repo guchi-apps/issue-deck --issue 1",
        "gh issue edit 319 --add-label 11.local",
        "gh issue edit 320 --remove-label 11.local",
        "gh issue edit 319 --repo guchi-apps/aide --remove-label 11.local",
        "gh issue close 319",
      ];
      for (const command of forbidden) {
        const matched = prRules.filter((rule) => {
          const prefix = rule.endsWith(":*)");
          const inner = rule.replace(/^Bash\(/, "").replace(/:\*\)$/, "").replace(/\)$/, "");
          return command === inner || (prefix && command.startsWith(`${inner} `));
        });
        expect(matched, `${command} を通す規則がある: ${matched.join(", ")}`).toEqual([]);
      }
    });

    it("Issue番号が数字でなければ11.local解除の規則を足さない", () => {
      const withoutIssue = prRules.slice(0, 7);
      expect(prAllowedTools("guchi-apps/vps", "/home/guchi/apps/issue-deck/scripts")).toEqual(
        withoutIssue,
      );
      for (const bad of ["", "0", "12 --add-label x", "1,2", "*"]) {
        expect(
          prAllowedTools("guchi-apps/vps", "/home/guchi/apps/issue-deck/scripts", bad),
        ).toEqual(withoutIssue);
      }
      // リポジトリ名が不正なら`--repo`付きの形だけを落とす。
      expect(prAllowedTools("guchi-apps/*", "/x", "319")).toEqual([
        ...prRules.slice(0, 3),
        "Bash(gh issue edit 319 --remove-label 11.local)",
      ]);
    });

    it("リポジトリ名・スクリプトの場所が規則を割る・広げる形なら、その規則を足さない", () => {
      const base = prRules.slice(0, 3);
      expect(prAllowedTools()).toEqual(base);
      expect(prAllowedTools("guchi-apps/*", "/home/guchi/apps/issue-deck/scripts")).toEqual(base);
      expect(prAllowedTools("guchi-apps/a,b", "/x")).toEqual(base);
      expect(prAllowedTools("guchi-apps/vps", "scripts")).toEqual(prRules.slice(0, 5));
      expect(prAllowedTools("guchi-apps/vps", "/tmp/a b/scripts")).toEqual(prRules.slice(0, 5));
      // 末尾の`/`は落とす。
      expect(prAllowedTools("guchi-apps/vps", "/home/guchi/apps/issue-deck/scripts/")).toEqual(
        prRules.slice(0, 7),
      );
    });
  });

  describe("担当ブランチへのpushだけの規則（#5282）", () => {
    function pushAllowedTools(...args: string[]): string {
      return execFileSync(
        "bash",
        ["-c", 'set -u; source "$0"; agent_push_allowed_tools "$@"', SCRIPT_PATH, ...args],
        { encoding: "utf-8" },
      );
    }

    const pushRules = pushAllowedTools("852", "issue-852").split(",");

    it("担当ブランチをoriginへpushする3形だけを完全一致で許可する", () => {
      expect(pushRules).toEqual([
        "Bash(git push origin issue-852)",
        "Bash(git push -u origin issue-852)",
        "Bash(git push --set-upstream origin issue-852)",
      ]);
      // 前方一致（`:*`）にすると`--force`や別ブランチの指定まで通る。
      for (const rule of pushRules) {
        expect(rule.endsWith(":*)")).toBe(false);
      }
    });

    it("基本の規則には入らない（レビュー・統合セッションへは渡らない）", () => {
      for (const rule of pushRules) {
        expect(rules).not.toContain(rule);
      }
    });

    it("force・別ブランチ・他Issue・upstream任せのpushは通さない", () => {
      const forbidden = [
        "git push",
        "git push origin develop",
        "git push origin main",
        "git push -f origin issue-852",
        "git push --force origin issue-852",
        "git push origin +issue-852",
        "git push origin issue-852:develop",
        "git push origin HEAD",
        "git push origin issue-853",
        "git push -u origin issue-852 --force",
      ];
      for (const command of forbidden) {
        const inners = pushRules.map((rule) => rule.replace(/^Bash\(/, "").replace(/\)$/, ""));
        expect(inners, `${command} を通す規則がある`).not.toContain(command);
      }
    });

    it("ブランチが担当Issueのものでなければ何も足さない", () => {
      for (const [issue, branch] of [
        ["852", "develop"],
        ["852", "main"],
        ["852", "issue-853"],
        ["852", "issue-8520"],
        ["852", ""],
        ["", "issue-"],
        ["0", "issue-0"],
        ["1,2", "issue-1,2"],
        ["*", "issue-*"],
      ]) {
        expect(pushAllowedTools(issue, branch), `${issue} ${branch}`).toBe("");
      }
      expect(pushAllowedTools()).toBe("");
    });
  });

  describe("担当ブランチへのorigin/develop取り込みだけの規則（#6893）", () => {
    function mergeDevelopAllowedTools(...args: string[]): string {
      return execFileSync(
        "bash",
        ["-c", 'set -u; source "$0"; agent_merge_develop_allowed_tools "$@"', SCRIPT_PATH, ...args],
        { encoding: "utf-8" },
      );
    }

    const rule = mergeDevelopAllowedTools("6893", "issue-6893", "/home/guchi/apps/issue-deck/scripts");

    it("決まった入口の絶対パス1コマンドだけを完全一致で許可する", () => {
      expect(rule).toBe("Bash(/home/guchi/apps/issue-deck/scripts/agent-own-branch.sh merge-develop)");
      expect(rule.endsWith(":*)")).toBe(false);
      // 末尾の`/`は落とす。
      expect(
        mergeDevelopAllowedTools("6893", "issue-6893", "/home/guchi/apps/issue-deck/scripts/"),
      ).toBe(rule);
    });

    it("基本の規則には入らない（レビュー・統合・手作業セッションへは渡らない）", () => {
      expect(rules).not.toContain(rule);
    });

    it("素のgit merge・PRマージ・相対パス・余分な引数は通さない", () => {
      const inner = rule.replace(/^Bash\(/, "").replace(/\)$/, "");
      const forbidden = [
        "git merge origin/develop",
        "git merge develop",
        "git pull",
        "gh pr merge 1",
        "scripts/agent-own-branch.sh merge-develop",
        "/home/guchi/apps/issue-deck/scripts/agent-own-branch.sh merge-develop origin/main",
        "/home/guchi/apps/issue-deck/scripts/agent-own-branch.sh push",
      ];
      for (const command of forbidden) {
        expect(inner).not.toBe(command);
      }
    });

    it("担当ブランチ以外・不正なIssue番号・安全でないscripts_dirでは何も足さない", () => {
      for (const args of [
        ["6893", "develop", "/opt/scripts"],
        ["6893", "main", "/opt/scripts"],
        ["6893", "issue-6894", "/opt/scripts"],
        ["0", "issue-0", "/opt/scripts"],
        ["", "issue-", "/opt/scripts"],
        ["6893", "issue-6893", "scripts"],
        ["6893", "issue-6893", "/tmp/a b/scripts"],
        ["6893", "issue-6893", "/tmp/a,b/scripts"],
        ["6893", "issue-6893", "/tmp/*/scripts"],
        ["6893", "issue-6893", ""],
      ]) {
        expect(mergeDevelopAllowedTools(...args), args.join(" ")).toBe("");
      }
      expect(mergeDevelopAllowedTools()).toBe("");
    });
  });
});

describe("agent_gemini_allowed_tools", () => {
  const gemini = execFileSync(
    "bash",
    ["-c", 'source "$0"; agent_gemini_allowed_tools "$@"', SCRIPT_PATH, "12", "/opt/scripts"],
    { encoding: "utf-8" },
  ).split(",");

  it("pushとIssueのラベル操作は直接許可せず、専用スクリプトを通す", () => {
    expect(gemini).toContain("Bash(/opt/scripts/agent-own-branch.sh:*)");
    expect(gemini.filter((rule) => /git push|gh issue (edit|close)|gh pr merge/.test(rule))).toEqual([]);
  });

  it("作業ツリー内の相対パスのスクリプトは許可しない", () => {
    expect(gemini.filter((rule) => rule.startsWith("Bash(scripts/"))).toEqual([]);
  });

  it("画像取得・見た目案登録・ファイル種別確認は絶対パスで許可し、生のfileは許可しない", () => {
    expect(gemini).toContain("Bash(/opt/scripts/fetch-issue-images.sh:*)");
    expect(gemini).toContain("Bash(/opt/scripts/lib/issue-artifact.sh:*)");
    expect(gemini).toContain("Bash(/opt/scripts/agent-file-type.py:*)");
    expect(gemini).not.toContain("Bash(file:*)");
  });
});
