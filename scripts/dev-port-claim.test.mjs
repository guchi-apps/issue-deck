// ポートの予約（#6534）。帯の中で重なったIssueへ、別々のポートを割り当てる
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

let base;
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "port-claim-"));
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

// 呼び出し元と同じ`set -euo pipefail`で動かす
const sh = (script) =>
  execFileSync("bash", ["-c", `set -euo pipefail; source scripts/lib/dev-server.sh; B="$1"; ${script}`, "bash", base], {
    encoding: "utf8",
  }).trim();
const canListTcp = sh("os_compat_can_list_tcp && echo yes || echo no") === "yes";
const allocate = (issue, band = "29000 100") => Number(sh(`dev_server_allocate_port "$B" ${issue} ${band}`));
const worktree = (issue) => mkdirSync(join(base, `issue-${issue}`), { recursive: true });
const claimFile = (port) => join(base, ".dev-servers/ports", String(port));

describe("dev_server_allocate_port", () => {
  it("重ならなければ「ベース値 + Issue番号」のまま", () => {
    expect(allocate(5)).toBe(29005);
    expect(readFileSync(claimFile(29005), "utf8")).toBe("5\n");
  });

  it("折り返しで重なるIssueは次の空きへずらし、再開しても変わらない", () => {
    expect(allocate(5)).toBe(29005);
    expect(allocate(104)).toBe(29006);
    expect(allocate(203)).toBe(29007);
    worktree(5);
    expect(allocate(104)).toBe(29006);
    expect(allocate(5)).toBe(29005);
  });

  it("帯の端では先頭へ戻り、確認環境のベース値 + 0は使わない", () => {
    expect(allocate(99)).toBe(29099);
    expect(allocate(198)).toBe(29001);
  });

  it("予約を持たない以前からのworktreeのポートを避ける", () => {
    worktree(5);
    expect(allocate(104)).toBe(29006);
  });

  it("worktreeの無い古い予約は引き取り、できたばかりの予約は残す", () => {
    allocate(5);
    expect(allocate(104)).toBe(29006);
    const old = new Date(Date.now() - 3_600_000);
    utimesSync(claimFile(29005), old, old);
    expect(allocate(203)).toBe(29005);
  });

  it("worktreeがある予約は古くても引き取らない", () => {
    worktree(5);
    allocate(5);
    const old = new Date(Date.now() - 86_400_000);
    utimesSync(claimFile(29005), old, old);
    expect(allocate(104)).toBe(29006);
  });

  it("別の場所のプロセスが待ち受けているポートを避け、自分の待ち受けは避けない", () => {
    // 待ち受けの一覧を差し替え、`ss`・`lsof`の無い環境でも判断そのものを確かめる
    const listenAt = (cwd) => `os_compat_can_list_tcp() { return 0; }
      os_compat_tcp_listeners() { if [[ "$1" == 29005 ]]; then printf '127.0.0.1:29005\\t4321\\n'; fi; }
      dev_server_cwd_of() { printf '%s' "${cwd}"; }`;
    expect(sh(`${listenAt("$B/issue-5")}; dev_server_allocate_port "$B" 5 29000 100`)).toBe("29005");
    sh(`dev_server_release_port "$B" 5`);
    expect(sh(`${listenAt("/elsewhere")}; dev_server_allocate_port "$B" 5 29000 100`)).toBe("29006");
  });

  // 待ち受けを調べる手段が無い環境では「空いている」とみなす設計なので、実物を通す確認は
  // 手段がある環境（CI・サブPC・Mac mini）でだけ行う
  it.skipIf(!canListTcp)("実際に待ち受けているポートを避ける", async () => {
    const server = createServer();
    await new Promise((resolve) => server.listen(29005, "127.0.0.1", resolve));
    try {
      expect(allocate(5)).toBe(29006);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("ブラウザが拒否するポートへはずらさない", () => {
    worktree(65);
    expect(allocate(65, "6500 100")).toBe(6565);
    expect(allocate(164, "6500 100")).toBe(6567);
  });

  it("帯を変えたら、帯の外の予約は使わない", () => {
    expect(allocate(5)).toBe(29005);
    expect(allocate(5, "64000 100")).toBe(64005);
    // 古い予約が残ると、止める側が使っていないほうのポートを引く
    expect(sh(`dev_server_session_port "$B" 5 64000 100`)).toBe("64005");
  });

  it("同時に起こしても同じポートを配らない", () => {
    const out = sh(`for n in 5 104 203 302 401 500; do (dev_server_allocate_port "$B" $n 29000 100; echo) & done; wait`);
    expect(new Set(out.split("\n")).size).toBe(6);
  });

  it("帯が埋まっているときは計算上のポートへ戻す", () => {
    for (const n of [1, 2, 3]) {
      worktree(n);
      allocate(n, "29000 4");
    }
    expect(allocate(4, "29000 4")).toBe(29001);
  });
});

describe("予約を見る側", () => {
  it("止める側はずらしたポートを引き、予約が無ければ計算上のポートを引く", () => {
    worktree(5);
    allocate(104);
    expect(sh(`dev_server_session_port "$B" 104 29000 100`)).toBe("29006");
    expect(sh(`dev_server_session_port "$B" 5 29000 100`)).toBe("29005");
  });

  it("ベース値が空ならissue-deckの帯（4000・幅2000）で引く", () => {
    // cleanup-worktrees.shは、対応表から引けなかった値を空文字のまま渡す
    expect(sh(`dev_server_session_port "$B" 2470 "" ""`)).toBe("4471");
    expect(sh(`dev_server_session_port "$B" 566 6000 ""`)).toBe("6567");
  });

  it("片付けると自分の予約だけ消える", () => {
    allocate(5);
    allocate(104);
    sh(`dev_server_release_port "$B" 104`);
    expect(readdirSync(join(base, ".dev-servers/ports"))).toEqual(["29005"]);
    expect(existsSync(claimFile(29006))).toBe(false);
  });

  it("ずらした理由を案内する", () => {
    expect(sh(`dev_server_port_note 104 29000 100 29006`)).toContain("ほかのIssueが使っているため");
    expect(sh(`dev_server_port_note 104 29000 100 29005`)).toContain("折り返して");
  });
});
