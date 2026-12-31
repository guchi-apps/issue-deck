// `scripts/cleanup-worktrees.sh`の「PRが終わったworktree」の例外（#6392）。
//
// PRのマージ・クローズから24時間経ったworktreeは、PRに含まれるコミットとlockfile・`.artifacts/`
// だけの変更を無視して消す。**消す側へ緩める判定なので、残す側の境界を固定しておく。**
//
// gitは実物（一時ディレクトリのbareリポジトリとclone）、`gh`はPATHの手前の偽物を使う。偽物は
// `--jq`を通した後の形（`番号<TAB>状態<TAB>閉じた時刻<TAB>head SHA`）をそのまま返す。

import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const script = path.join(repoRoot, "scripts/cleanup-worktrees.sh");
// 実行中の本物のセッションと番号が重ならないようにする。
const ISSUE = "990001";
const HOURS_AGO = (hours) => Math.floor(Date.now() / 1000) - hours * 3600;

const tempDirs = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

function git(cwd, ...args) {
  return execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
    encoding: "utf8",
  }).trim();
}

/** developに未反映のコミットを1件持つworktreeを作る（squashマージ後の状態）。 */
function setup({ baseName = "demo-worktrees" } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cleanup-worktrees-test-"));
  tempDirs.push(root);
  const origin = path.join(root, "origin.git");
  const clone = path.join(root, "apps/demo");
  const worktree = path.join(root, `apps/${baseName}/issue-${ISSUE}`);
  const binDir = path.join(root, "bin");
  const config = path.join(root, "local-repos.conf");
  const prFile = path.join(root, "prs.tsv");

  execFileSync("git", ["init", "-q", "--bare", "-b", "develop", origin]);
  execFileSync("git", ["clone", "-q", origin, clone], { stdio: "pipe" });
  git(clone, "switch", "-q", "-c", "develop");
  fs.writeFileSync(path.join(clone, "package-lock.json"), "{}\n");
  git(clone, "add", ".");
  git(clone, "commit", "-q", "-m", "init");
  git(clone, "push", "-q", "origin", "develop");
  git(clone, "worktree", "add", "-q", "-b", `issue-${ISSUE}`, worktree, "develop");
  fs.writeFileSync(path.join(worktree, "feature.txt"), "feature\n");
  git(worktree, "add", ".");
  git(worktree, "commit", "-q", "-m", "feature");

  fs.writeFileSync(config, `test/demo ${clone}\n`);
  fs.mkdirSync(binDir);
  fs.writeFileSync(
    path.join(binDir, "gh"),
    `#!/usr/bin/env bash\ncase "$*" in *"--state all"*) cat "${prFile}" 2>/dev/null ;; esac\n`,
    { mode: 0o755 },
  );

  const head = git(worktree, "rev-parse", "HEAD");
  const setPrs = (...rows) =>
    fs.writeFileSync(prFile, rows.map((row) => row.join("\t")).join("\n") + "\n");
  const run = (target = ["--repo", "test/demo"], env = {}) =>
    execFileSync(
      "bash",
      [script, ...target, "--yes", "--no-fetch", "--min-age-minutes", "0"],
      {
        encoding: "utf8",
        stdio: "pipe",
        env: {
          ...process.env,
          HOME: root,
          PATH: `${binDir}:${process.env.PATH}`,
          ISSUE_DECK_LOCAL_REPOS_CONFIG: config,
          ...env,
        },
      },
    );
  return { root, clone, worktree, head, setPrs, run };
}

describe("PRが終わったworktreeの掃除", () => {
  it("マージから24時間経てば、squash分のコミットとlockfile・.artifacts/を無視して消す", () => {
    const { clone, worktree, head, setPrs, run } = setup();
    fs.writeFileSync(path.join(worktree, "package-lock.json"), '{"changed":true}\n');
    fs.writeFileSync(path.join(worktree, "pnpm-lock.yaml"), "new\n");
    fs.mkdirSync(path.join(worktree, ".artifacts"));
    fs.writeFileSync(path.join(worktree, ".artifacts/shot.html"), "x\n");
    setPrs([12, "MERGED", HOURS_AGO(25), head]);

    const output = run();

    expect(output).toContain(
      "PR #12 マージ済み・24時間経過（squash分のコミット1件・lockfile・.artifacts/の変更を無視）",
    );
    expect(fs.existsSync(worktree)).toBe(false);
    expect(git(clone, "branch", "--list", `issue-${ISSUE}`)).toBe("");
  });

  it("クローズしたPRでも24時間経てば消す", () => {
    const { worktree, head, setPrs, run } = setup();
    setPrs([13, "CLOSED", HOURS_AGO(30), head]);

    expect(run()).toContain("PR #13 クローズ済み・24時間経過（PRに含まれるコミット1件を無視）");
    expect(fs.existsSync(worktree)).toBe(false);
  });

  it.each([
    ["PRが無い", () => []],
    ["マージから24時間経っていない", (head) => [[12, "MERGED", HOURS_AGO(23), head]]],
    [
      "OPENのPRがある",
      (head) => [
        [12, "MERGED", HOURS_AGO(48), head],
        [14, "OPEN", 0, head],
      ],
    ],
  ])("%sときは残す", (_label, rows) => {
    const { worktree, head, setPrs, run } = setup();
    setPrs(...rows(head));

    run();

    expect(fs.existsSync(worktree)).toBe(true);
  });

  it("PRのheadより後に足したコミットがあれば残す", () => {
    const { worktree, head, setPrs, run } = setup();
    fs.writeFileSync(path.join(worktree, "later.txt"), "later\n");
    git(worktree, "add", ".");
    git(worktree, "commit", "-q", "-m", "later");
    setPrs([12, "MERGED", HOURS_AGO(25), head]);

    run();

    expect(fs.existsSync(worktree)).toBe(true);
  });

  it("lockfile以外の変更があれば、何も戻さず残す", () => {
    const { worktree, head, setPrs, run } = setup();
    fs.writeFileSync(path.join(worktree, "package-lock.json"), '{"changed":true}\n');
    fs.writeFileSync(path.join(worktree, "feature.txt"), "edited\n");
    setPrs([12, "MERGED", HOURS_AGO(25), head]);

    expect(run()).toContain("未コミットの変更が 2 件ある");
    expect(fs.readFileSync(path.join(worktree, "package-lock.json"), "utf8")).toContain("changed");
  });
});

describe("改名前の置き場に残ったworktreeの掃除", () => {
  it.each([
    ["--repo", ["--repo", "test/demo"]],
    // 現在の名前の置き場が無くても、対象外にしない。
    ["--all-repos", ["--all-repos"]],
  ])("%sで、旧名の置き場の生成物ごと消す", (_label, target) => {
    const { root, worktree, head, setPrs, run } = setup({ baseName: "old-demo-worktrees" });
    const prompt = path.join(root, `apps/old-demo-worktrees/.prompts/issue-${ISSUE}.md`);
    fs.mkdirSync(path.dirname(prompt));
    fs.writeFileSync(prompt, "prompt\n");
    setPrs([12, "MERGED", HOURS_AGO(25), head]);

    run(target);

    expect(fs.existsSync(worktree)).toBe(false);
    expect(fs.existsSync(prompt)).toBe(false);
  });

  it("*-worktrees でない場所のworktreeは触らない", () => {
    const { worktree, head, setPrs, run } = setup({ baseName: "manual" });
    setPrs([12, "MERGED", HOURS_AGO(25), head]);

    run();

    expect(fs.existsSync(worktree)).toBe(true);
  });
});

// 待ち受けを調べる手段（Linuxは`ss`）が無い環境では止めに行かない設計なので、実物を通すのは
// 手段がある環境（CI・サブPC・Mac mini）だけにする
const canListTcp =
  spawnSync("bash", ["-c", "source scripts/lib/os-compat.sh; os_compat_can_list_tcp"], { cwd: repoRoot })
    .status === 0;

describe.skipIf(!canListTcp)("消す前の開発サーバーの停止（#6534）", () => {
  const pids = [];
  afterEach(() => {
    while (pids.length > 0) {
      try {
        process.kill(pids.pop(), "SIGKILL");
      } catch {
        // 止まっているのが期待どおり
      }
    }
  });
  const alive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  /** worktreeをcwdにして待ち受けるプロセスを起こす。空いているポートはOSに選ばせる。 */
  function listenIn(worktree) {
    const portFile = path.join(path.dirname(worktree), "port");
    const server = `const s=require("net").createServer().listen(0,"127.0.0.1",()=>require("fs").writeFileSync(process.argv[1],String(s.address().port)))`;
    // 親のシェルを先に終わらせて切り離す（子のままだと、このテストが回収するまでゾンビで残る）
    const pid = Number(
      execFileSync(
        "bash",
        [
          "-c",
          '"$1" -e "$2" "$3" >/dev/null 2>&1 & echo $!; for _ in {1..100}; do [[ -s "$3" ]] && exit 0; sleep 0.05; done; exit 1',
          "bash",
          process.execPath,
          server,
          portFile,
        ],
        { cwd: worktree, encoding: "utf8" },
      ),
    );
    pids.push(pid);
    return { pid, port: Number(fs.readFileSync(portFile, "utf8")) };
  }

  function claim(worktree, port) {
    const file = path.join(path.dirname(worktree), ".dev-servers/ports", String(port));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${ISSUE}\n`);
    return file;
  }

  function finished() {
    const context = setup();
    context.setPrs([12, "MERGED", HOURS_AGO(25), context.head]);
    const conf = path.join(context.root, "ports.conf");
    return { ...context, conf, runWithPorts: () => context.run(undefined, { ISSUE_DECK_LOCAL_REPO_PORTS_CONFIG: conf }) };
  }

  it("ずらしたポートで動いている開発サーバーを止め、予約も消す", () => {
    const { worktree, conf, runWithPorts } = finished();
    const { pid, port } = listenIn(worktree);
    const file = claim(worktree, port);
    fs.writeFileSync(conf, "test/demo 29000 100\n");

    runWithPorts();

    expect(alive(pid)).toBe(false);
    expect(fs.existsSync(worktree)).toBe(false);
    expect(fs.existsSync(file)).toBe(false);
  });

  it("ポート帯を引けないリポジトリでは止めに行かず、掃除は最後まで進む", () => {
    const { worktree, conf, runWithPorts } = finished();
    const { pid, port } = listenIn(worktree);
    const file = claim(worktree, port);
    fs.writeFileSync(conf, "test/other 29000 100\n");

    runWithPorts();

    expect(alive(pid)).toBe(true);
    expect(fs.existsSync(worktree)).toBe(false);
    expect(fs.existsSync(file)).toBe(false);
  });
});

describe("依存待ちで閉じたセッションのworktree（#6690）", () => {
  it("閉じた一覧にあるworktreeは残し、一覧から外れれば消す", () => {
    const { clone, worktree, run, setPrs, head, root } = setup();
    setPrs([12, "MERGED", HOURS_AGO(48), head]);
    const list = path.join(root, "suspended");
    fs.writeFileSync(list, `demo-issue-${ISSUE}\n`);

    run(undefined, { ISSUE_DECK_SUSPENDED_SESSIONS_FILE: list });
    expect(fs.existsSync(worktree)).toBe(true);

    fs.writeFileSync(list, "");
    run(undefined, { ISSUE_DECK_SUSPENDED_SESSIONS_FILE: list });
    expect(fs.existsSync(worktree)).toBe(false);
    expect(git(clone, "branch", "--list", `issue-${ISSUE}`)).toBe("");
  });
});
