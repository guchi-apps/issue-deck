// 公開の自動修正のランナー（#5714）。`curl`と`claude`を代役にして、一時リポジトリで
// 「直す内容を取得 → 展開 → 修正 → コミット → release-fix/* へpush → 報告」を通す。
// 特に、**リリースブランチ自体は進めない**ことと、直す変更が無ければpushしないことを固定する。

import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const runner = path.join(repoRoot, "scripts", "run-release-fix.sh");
const tempDirs = [];

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop(), { recursive: true, force: true });
});

const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();

function run({ claude, pushBranch = "release-fix/3-1", prepare, gh = "exit 0", stubs = {} }) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "release-fix-"));
  tempDirs.push(dir);
  const origin = path.join(dir, "origin.git");
  const clone = path.join(dir, "clone");
  execFileSync("git", ["init", "--quiet", "--bare", "-b", "main", origin]);
  execFileSync("git", ["clone", "--quiet", origin, clone], { stdio: "ignore" });
  writeFileSync(path.join(clone, "add.js"), "a - b\n");
  git(clone, "add", "-A");
  git(clone, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "--quiet", "-m", "init");
  git(clone, "push", "--quiet", "origin", "HEAD:main", "HEAD:release/3");
  const commit = (file, text, message) => {
    writeFileSync(path.join(clone, file), text);
    git(clone, "add", "-A");
    git(clone, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "--quiet", "-m", message);
    return git(clone, "rev-parse", "HEAD");
  };
  // 既定は初期コミットを対象にする。モードごとの試験は、対象と追加の指定を作り替える
  const extra = prepare ? prepare({ clone, commit, init: git(clone, "rev-parse", "HEAD") }) : {};
  const head = extra.headSha ?? git(clone, "rev-parse", "HEAD");

  const bin = path.join(dir, "bin");
  mkdirSync(bin);
  const reports = path.join(dir, "reports.jsonl");
  const context = JSON.stringify({ branch: "release/3", headSha: head, pushBranch, budgetUsd: 10, instruction: "足し算にする", ...extra });
  const stub = (name, body) => {
    writeFileSync(path.join(bin, name), `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(path.join(bin, name), 0o755);
  };
  stub(
    "curl",
    `cat >/dev/null
body=""
while (($#)); do [[ "$1" == "--data-binary" ]] && body="$2"; shift; done
if [[ -z "$body" ]]; then printf '%s' '${context}'; else printf '%s\\n' "$body" >>'${reports}'; fi`,
  );
  const promptFile = path.join(dir, "prompt.txt");
  stub("claude", `cat >'${promptFile}'\n${claude}`);
  stub("gh", gh);
  for (const [name, body] of Object.entries(stubs)) stub(name, body);
  const repos = path.join(dir, "repos.conf");
  writeFileSync(repos, `guchi-apps/issue-deck ${clone}\n`);

  execFileSync("bash", [runner, "--run", "guchi-apps", "issue-deck", "job1", "sonnet"], {
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      APP_BASE_URL: "http://example.invalid",
      DISPATCH_SECRET: "secret",
      DISPATCH_HOST_NAME: "test-host",
      ISSUE_DECK_LOCAL_REPOS_CONFIG: repos,
      ISSUE_DECK_RELEASE_FIX_ROOT: path.join(dir, "work"),
    },
    stdio: "pipe",
  });
  const sent = existsSync(reports) ? readFileSync(reports, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
  const prompt = existsSync(promptFile) ? readFileSync(promptFile, "utf8") : "";
  return { origin, head, last: sent.at(-1), prompt };
}

const result = (structured) => `printf '%s' '${JSON.stringify({ subtype: "success", total_cost_usd: 1.25, structured_output: structured })}'`;

// 取り込む前の確認（#6715）の代役。`bwrap`は隔離せず、`node_modules`を展開先へ結んでから実行する
const fakeBwrap = `while (($#)); do
  case "$1" in
    --chdir) cd "$2"; shift 2 ;;
    --ro-bind) [[ "$3" == */node_modules ]] && ln -sfn "$2" "$3"; shift 3 ;;
    --) shift; exec "$@" ;;
    *) shift ;;
  esac
done`;

// `expected.txt`と`add.js`が一致すれば成功するテストを1件持つ`vitest`の代役
const fakeVitest = `#!/usr/bin/env bash
for arg in "$@"; do [[ "$arg" == --outputFile=* ]] && out="\${arg#--outputFile=}"; done
status=passed
[[ ! -f expected.txt || "$(cat add.js)" == "$(cat expected.txt)" ]] || status=failed
printf '{"testResults":[{"name":"%s/add.test.mjs","status":"%s","message":"","assertionResults":[{"status":"%s","fullName":"足し算","failureMessages":["expected a - b"]}]}]}' "$PWD" "$status" "$status" >"$out"
[[ $status == passed ]]
`;

const withTest = (expected) => ({ clone, commit }) => {
  mkdirSync(path.join(clone, "node_modules", ".bin"), { recursive: true });
  writeFileSync(path.join(clone, "node_modules", ".bin", "vitest"), fakeVitest);
  chmodSync(path.join(clone, "node_modules", ".bin", "vitest"), 0o755);
  writeFileSync(path.join(clone, ".gitignore"), "node_modules\n");
  const headSha = commit("expected.txt", `${expected}\n`, "test");
  git(clone, "push", "--quiet", "origin", "HEAD:release/3");
  return { headSha };
};

const bwrapWorks = (() => {
  try {
    execFileSync("bwrap", ["--ro-bind", "/", "/", "--unshare-all", "true"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

// 遅い実行先（Mac miniの統合検証）で既定の5秒に近づくため、制限時間を延ばす（#5783）
describe("run-release-fix.sh", { timeout: 10_000 }, () => {
  it("直した内容をrelease-fix/*へpushして報告し、リリースブランチは進めない", () => {
    const { origin, head, last } = run({ claude: `echo 'a + b' >add.js\n${result({ status: "fixed", summary: "直した" })}` });
    expect(last).toMatchObject({ status: "succeeded", releaseFix: { outcome: "pushed", costUsd: 1.25, summary: "直した" } });
    expect(git(origin, "rev-parse", "release-fix/3-1")).toBe(last.releaseFix.resultSha);
    expect(git(origin, "rev-parse", "release-fix/3-1^")).toBe(head);
    expect(git(origin, "rev-parse", "release/3")).toBe(head);
  });

  it("プロンプトの1行目に使用量の帰属先を書く", () => {
    const { prompt } = run({ claude: result({ status: "cannot", summary: "確認のみ" }) });
    expect(prompt.startsWith("使用量の帰属: repository=guchi-apps/issue-deck publication=3\n")).toBe(true);
  });

  it("版上げ前に必ず失敗するversion-tag-checkのログは添付しない（#6306）", () => {
    const { prompt } = run({
      claude: result({ status: "cannot", summary: "確認のみ" }),
      gh: `if [[ "$2" == list ]]; then echo 1; else
  printf 'version-tag-check / version-tag-check\\tstep\\tタグが重複\\n'
  printf 'version-tag-check / deploy-config-check\\tstep\\t設定の不足\\n'
fi`,
    });
    expect(prompt).toContain("設定の不足");
    expect(prompt).not.toContain("タグが重複");
  });

  it("指示に、変えた内容を期待するテストも直すことを入れる（#6715）", () => {
    const { prompt } = run({ claude: result({ status: "cannot", summary: "確認のみ" }) });
    expect(prompt).toContain("変える前の内容を期待しているテスト");
  });

  // 1回目はコードだけ直してテストを残し、失敗を渡された2回目で`retry`を実行する
  const staleTest = (retry) => `if grep -q '前回の修正で増えた失敗' "$PROMPT_COPY"; then
  grep -q 'add.test.mjs > 足し算' "$PROMPT_COPY" && ${retry}
else echo 'a + b' >add.js; fi
${result({ status: "fixed", summary: "直した" })}`;
  const runStale = (retry) =>
    run({
      // 代役は指示を標準入力から受けるので、読めるように写しておく
      claude: `PROMPT_COPY="$(mktemp)"; cp "$(dirname "$0")/../prompt.txt" "$PROMPT_COPY"\n${staleTest(retry)}`,
      prepare: withTest("a - b"),
      stubs: { bwrap: fakeBwrap },
    });

  it("修正でテストが落ちたら、取り込む前にもう一度直させる（#6715）", () => {
    const { origin, head, last } = runStale("echo 'a + b' >expected.txt");
    expect(last.releaseFix).toMatchObject({ outcome: "pushed", costUsd: 2.5, summary: "直した" });
    expect(git(origin, "show", "release-fix/3-1:expected.txt")).toBe("a + b");
    expect(git(origin, "rev-parse", "release-fix/3-1^")).toBe(head);
  }, 30_000);

  it("直し直しても落ちるならpushしない（#6715）", () => {
    const { origin, last } = runStale("echo x >note.txt");
    expect(last).toMatchObject({ status: "failed", releaseFix: { outcome: "failed", costUsd: 2.5 } });
    expect(last.releaseFix.summary).toContain("add.test.mjs > 足し算");
    expect(() => git(origin, "rev-parse", "--verify", "release-fix/3-1")).toThrow();
  }, 30_000);

  it("修正前から落ちているテストは、直させる理由にしない（#6715）", () => {
    const { last } = run({
      claude: `echo 'a + b' >add.js\n${result({ status: "fixed", summary: "直した" })}`,
      prepare: withTest("c"),
      stubs: { bwrap: fakeBwrap },
    });
    expect(last.releaseFix).toMatchObject({ outcome: "pushed", costUsd: 1.25, summary: "直した" });
  }, 30_000);

  it("型チェックが通ってもテストを実行できなければ、要約に残す（#6727）", () => {
    const { last } = run({
      claude: `echo 'a + b' >add.js\n${result({ status: "fixed", summary: "直した" })}`,
      prepare: ({ clone, commit }) => {
        mkdirSync(path.join(clone, "node_modules", ".bin"), { recursive: true });
        for (const [name, code] of [["tsc", 0], ["vitest", 1]]) {
          writeFileSync(path.join(clone, "node_modules", ".bin", name), `#!/usr/bin/env bash\nexit ${code}\n`);
          chmodSync(path.join(clone, "node_modules", ".bin", name), 0o755);
        }
        writeFileSync(path.join(clone, ".gitignore"), "node_modules\n");
        const headSha = commit("tsconfig.json", "{}\n", "tsconfig");
        git(clone, "push", "--quiet", "origin", "HEAD:release/3");
        return { headSha };
      },
      stubs: { bwrap: fakeBwrap },
    });
    expect(last.releaseFix).toMatchObject({ outcome: "pushed", summary: "直した（テストは実行できていません）" });
  }, 30_000);

  it("Prisma Clientの生成に失敗したら型チェックを使わず理由を報告する", () => {
    const { last } = run({
      claude: `echo 'a + b' >add.js\n${result({ status: "fixed", summary: "直した" })}`,
      prepare: ({ clone, commit }) => {
        mkdirSync(path.join(clone, "node_modules", ".bin"), { recursive: true });
        mkdirSync(path.join(clone, "prisma"));
        for (const [name, body] of [["prisma", "echo generation-failed >&2; exit 1"], ["tsc", "exit 99"]]) {
          const file = path.join(clone, "node_modules", ".bin", name);
          writeFileSync(file, `#!/usr/bin/env bash\n${body}\n`);
          chmodSync(file, 0o755);
        }
        writeFileSync(path.join(clone, "prisma", "schema.prisma"), "// schema\n");
        writeFileSync(path.join(clone, ".gitignore"), "node_modules\n");
        const headSha = commit("tsconfig.json", "{}\n", "tsconfig");
        git(clone, "push", "--quiet", "origin", "HEAD:release/3");
        return { headSha };
      },
      stubs: { bwrap: fakeBwrap },
    });
    expect(last.releaseFix.summary).toContain("Prisma Clientの生成に失敗");
    expect(last.releaseFix.outcome).toBe("pushed");
  }, 30_000);

  it("型エラー内の展開先の違いを除いて比較する", () => {
    const { last } = run({
      claude: `echo 'a + b' >add.js\n${result({ status: "fixed", summary: "直した" })}`,
      prepare: ({ clone, commit }) => {
        const bin = path.join(clone, "node_modules", ".bin");
        mkdirSync(bin, { recursive: true });
        writeFileSync(path.join(bin, "tsc"), '#!/usr/bin/env bash\nprintf "src/a.ts(1,1): error TS1234: %s/node_modules/.prisma/client/index\\n" "$PWD"\nexit 2\n');
        chmodSync(path.join(bin, "tsc"), 0o755);
        writeFileSync(path.join(clone, ".gitignore"), "node_modules\n");
        const headSha = commit("tsconfig.json", "{}\n", "tsconfig");
        git(clone, "push", "--quiet", "origin", "HEAD:release/3");
        return { headSha };
      },
      stubs: { bwrap: fakeBwrap },
    });
    expect(last.releaseFix.outcome).toBe("pushed");
    expect(last.releaseFix.summary).toBe("直した");
  }, 30_000);

  it.skipIf(!bwrapWorks)("npm構成の生成先を隔離された書き込み可能な領域に重ねる", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "release-fix-prisma-"));
    tempDirs.push(dir);
    const work = path.join(dir, "work");
    const modules = path.join(dir, "modules");
    mkdirSync(path.join(modules, ".prisma"), { recursive: true });
    mkdirSync(`${work}.prisma`, { recursive: true });
    mkdirSync(work);
    execFileSync("bash", ["-c", 'source "$1"; release_fix_sandbox "$2" "$3" /usr/bin/bash -c "echo generated > node_modules/.prisma/client"', "_", path.join(repoRoot, "scripts/lib/release-fix-verify.sh"), work, modules]);
    expect(readFileSync(path.join(`${work}.prisma`, "client"), "utf8")).toBe("generated\n");
    expect(existsSync(path.join(modules, ".prisma", "client"))).toBe(false);
  }, 60_000);

  it.skipIf(!bwrapWorks)("テストを流す隔離環境には、環境変数もホームのファイルも渡らない（#6715）", () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "release-fix-home-"));
    tempDirs.push(home);
    const work = path.join(home, "work");
    const modules = mkdtempSync(path.join(os.tmpdir(), "release-fix-modules-"));
    tempDirs.push(modules);
    mkdirSync(work);
    writeFileSync(path.join(home, "secret.env"), "DISPATCH_SECRET=x\n");
    const out = execFileSync(
      "bash",
      [
        "-c",
        'source "$1"; release_fix_sandbox "$2" "$3" /usr/bin/bash -c \'echo "secret=${DISPATCH_SECRET:-none}"; ls "$HOME"/secret.env 2>/dev/null || echo "file=none"\'',
        "_",
        path.join(repoRoot, "scripts/lib/release-fix-verify.sh"),
        work,
        modules,
      ],
      { encoding: "utf8", env: { ...process.env, HOME: home, DISPATCH_SECRET: "leak" } },
    );
    expect(out).toContain("secret=none");
    expect(out).toContain("file=none");
  }, 60_000);

  it("変更が無ければpushしない", () => {
    const { origin, last } = run({ claude: result({ status: "fixed", summary: "何もしていない" }) });
    expect(last.releaseFix.outcome).toBe("no_change");
    expect(() => git(origin, "rev-parse", "--verify", "release-fix/3-1")).toThrow();
  });

  it("pushする先がrelease-fix/*でなければ何もしない", () => {
    const { origin, head, last } = run({ pushBranch: "main", claude: "echo x >add.js" });
    expect(last.status).toBe("failed");
    expect(git(origin, "rev-parse", "main")).toBe(head);
  });

  it("drop: 指定したコミットを打ち消してpushする（Claudeは使わない）", () => {
    let bad;
    const { origin, last } = run({
      claude: "exit 1",
      prepare: ({ clone, commit }) => {
        bad = commit("bad.js", "bad\n", "bad");
        git(clone, "push", "--quiet", "origin", "HEAD:release/3");
        return { mode: "drop", commits: bad };
      },
    });
    expect(last.releaseFix).toMatchObject({ outcome: "pushed", costUsd: 0 });
    expect(git(origin, "ls-tree", "--name-only", "release-fix/3-1")).toBe("add.js");
  });

  const conflict = ({ clone, commit, init }) => {
    const theirs = commit("add.js", "theirs\n", "theirs");
    git(clone, "push", "--quiet", "origin", "HEAD:main");
    git(clone, "checkout", "--quiet", "--detach", init);
    const ours = commit("add.js", "ours\n", "ours");
    git(clone, "push", "--quiet", "--force", "origin", "HEAD:release/3");
    return { mode: "merge", commits: theirs, headSha: ours };
  };

  it("merge: 競合を解消したマージコミットをpushする", () => {
    const { origin, last, head } = run({
      claude: `echo 'both' >add.js\n${result({ status: "fixed", summary: "両方を残した" })}`,
      prepare: conflict,
    });
    expect(last.releaseFix.outcome).toBe("pushed");
    expect(git(origin, "rev-parse", "release-fix/3-1^1")).toBe(head);
    expect(git(origin, "show", "release-fix/3-1:add.js")).toBe("both");
  });

  it("merge: 取り込んだ側に元からあるテストの失敗は、修正で増えたと数えない（#6727）", () => {
    const { last } = run({
      claude: `echo 'both' >add.js\n${result({ status: "fixed", summary: "両方を残した" })}`,
      prepare: ({ clone, commit, init }) => {
        withTest("unused")({ clone, commit: () => init });
        // `.gitignore`は片側にしか載らないので、代役の`node_modules`はクローン側で除外する
        writeFileSync(path.join(clone, ".git", "info", "exclude"), "node_modules\n");
        writeFileSync(path.join(clone, "expected.txt"), "zzz\n");
        const theirs = commit("add.js", "theirs\n", "theirs");
        git(clone, "push", "--quiet", "origin", "HEAD:main");
        git(clone, "checkout", "--quiet", "--detach", init);
        const ours = commit("add.js", "ours\n", "ours");
        git(clone, "push", "--quiet", "--force", "origin", "HEAD:release/3");
        return { mode: "merge", commits: theirs, headSha: ours };
      },
      stubs: { bwrap: fakeBwrap },
    });
    expect(last.releaseFix).toMatchObject({ outcome: "pushed", costUsd: 1.25, summary: "両方を残した" });
  }, 30_000);

  it("merge: 競合の印が残っていればpushしない", () => {
    const { origin, last } = run({ claude: result({ status: "fixed", summary: "解消したつもり" }), prepare: conflict });
    expect(last.releaseFix.outcome).toBe("no_change");
    expect(() => git(origin, "rev-parse", "--verify", "release-fix/3-1")).toThrow();
  });
});
