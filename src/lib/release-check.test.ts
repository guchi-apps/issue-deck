import { describe, expect, it } from "vitest";

import type { ReleaseHistoryItem } from "@/lib/github/release-api";
import {
  applyReleaseCheckLineToggle,
  applyReleaseCheckToggle,
  isReleaseToggleUnsettled,
  overlayReleaseCheckLineToggles,
  overlayReleaseCheckToggles,
  buildReleaseCheckIndex,
  buildReleaseCheckLineIndex,
  countUncheckedReleases,
  hasReachedReleaseCheckSince,
  resolveReleaseCheckLineState,
  resolveReleaseCheckLineStatus,
  resolveReleaseCheckStatus,
  selectUncheckedReleases,
} from "@/lib/release-check";

function makeEntry(overrides: Partial<ReleaseHistoryItem> = {}): ReleaseHistoryItem {
  return {
    repoFullName: "guchi-apps/issue-deck",
    tagName: "v1.0.0",
    name: null,
    htmlUrl: "https://github.com/guchi-apps/issue-deck/releases/tag/v1.0.0",
    publishedAt: "2026-09-02T05:00:00Z",
    body: null,
    ...overrides,
  };
}

const SINCE = "2026-09-01T00:00:00Z";

describe("resolveReleaseCheckStatus", () => {
  it("対象に選んでいないリポジトリは対象外になる", () => {
    const index = buildReleaseCheckIndex([], []);
    expect(resolveReleaseCheckStatus(makeEntry(), index)).toEqual({ kind: "out_of_scope" });
  });

  it("対象に加えた時刻より後のリリースは、記録が無ければ未確認になる", () => {
    const index = buildReleaseCheckIndex(
      [{ repoFullName: "guchi-apps/issue-deck", since: SINCE }],
      [],
    );
    expect(resolveReleaseCheckStatus(makeEntry(), index)).toEqual({ kind: "unchecked" });
  });

  it("対象に加えた時刻より前のリリースは対象外のまま（過去分を一斉に未確認にしない）", () => {
    const index = buildReleaseCheckIndex(
      [{ repoFullName: "guchi-apps/issue-deck", since: SINCE }],
      [],
    );
    const past = makeEntry({ publishedAt: "2026-08-20T00:00:00Z" });
    expect(resolveReleaseCheckStatus(past, index)).toEqual({ kind: "out_of_scope" });
  });

  it("記録があれば確認済みになり、確認した時刻を返す", () => {
    const index = buildReleaseCheckIndex(
      [{ repoFullName: "guchi-apps/issue-deck", since: SINCE }],
      [
        {
          repoFullName: "guchi-apps/issue-deck",
          tagName: "v1.0.0",
          checkedAt: "2026-09-03T10:00:00Z",
        },
      ],
    );
    expect(resolveReleaseCheckStatus(makeEntry(), index)).toEqual({
      kind: "checked",
      checkedAt: "2026-09-03T10:00:00Z",
    });
  });

  it("記録は同じリポジトリの別タグへ波及しない", () => {
    const index = buildReleaseCheckIndex(
      [{ repoFullName: "guchi-apps/issue-deck", since: SINCE }],
      [
        {
          repoFullName: "guchi-apps/issue-deck",
          tagName: "v1.0.0",
          checkedAt: "2026-09-03T10:00:00Z",
        },
      ],
    );
    expect(resolveReleaseCheckStatus(makeEntry({ tagName: "v1.1.0" }), index)).toEqual({
      kind: "unchecked",
    });
  });

  it("対象から外したリポジトリは、記録が残っていても対象外になる", () => {
    const index = buildReleaseCheckIndex(
      [],
      [
        {
          repoFullName: "guchi-apps/issue-deck",
          tagName: "v1.0.0",
          checkedAt: "2026-09-03T10:00:00Z",
        },
      ],
    );
    expect(resolveReleaseCheckStatus(makeEntry(), index)).toEqual({ kind: "out_of_scope" });
  });

  it("公開時刻が無いリリースは対象外にする", () => {
    const index = buildReleaseCheckIndex(
      [{ repoFullName: "guchi-apps/issue-deck", since: SINCE }],
      [],
    );
    expect(resolveReleaseCheckStatus(makeEntry({ publishedAt: null }), index)).toEqual({
      kind: "out_of_scope",
    });
  });

  it("日付として読めないsinceの行は対象に数えない", () => {
    const index = buildReleaseCheckIndex(
      [{ repoFullName: "guchi-apps/issue-deck", since: "not-a-date" }],
      [],
    );
    expect(resolveReleaseCheckStatus(makeEntry(), index)).toEqual({ kind: "out_of_scope" });
  });
});

describe("selectUncheckedReleases / countUncheckedReleases", () => {
  const entries = [
    makeEntry({ tagName: "v1.2.0" }),
    makeEntry({ tagName: "v1.1.0" }),
    makeEntry({ repoFullName: "guchi-apps/car-care", tagName: "v9.0.0" }),
  ];
  const index = buildReleaseCheckIndex(
    [{ repoFullName: "guchi-apps/issue-deck", since: SINCE }],
    [
      {
        repoFullName: "guchi-apps/issue-deck",
        tagName: "v1.1.0",
        checkedAt: "2026-09-03T10:00:00Z",
      },
    ],
  );

  it("未確認だけを残す（確認済みと対象外は落とす）", () => {
    expect(selectUncheckedReleases(entries, index).map((entry) => entry.tagName)).toEqual([
      "v1.2.0",
    ]);
  });

  it("件数は未確認の数と一致する", () => {
    expect(countUncheckedReleases(entries, index)).toBe(1);
  });
});

describe("hasReachedReleaseCheckSince", () => {
  const sinceMs = Date.parse(SINCE);

  it("基準より新しいリリースしか無ければ、まだ遡り足りない", () => {
    const entries = [makeEntry({ publishedAt: "2026-09-05T00:00:00Z" }), makeEntry()];
    expect(hasReachedReleaseCheckSince(entries, sinceMs)).toBe(false);
  });

  it("基準より前のリリースが1件出たら、そこで止めてよい", () => {
    const entries = [makeEntry(), makeEntry({ publishedAt: "2026-08-31T23:59:59Z" })];
    expect(hasReachedReleaseCheckSince(entries, sinceMs)).toBe(true);
  });

  it("公開時刻が無いリリースは判断材料にしない", () => {
    expect(hasReachedReleaseCheckSince([makeEntry({ publishedAt: null })], sinceMs)).toBe(false);
  });

  it("1件も取れていなければ、まだ遡り足りない扱いにする", () => {
    expect(hasReachedReleaseCheckSince([], sinceMs)).toBe(false);
  });
});

describe("applyReleaseCheckToggle", () => {
  const target = { repoFullName: "guchi-apps/issue-deck", tagName: "v1.0.0" };
  const now = new Date("2026-09-06T12:00:00Z");

  it("確認済みにすると記録が1件増える", () => {
    expect(applyReleaseCheckToggle([], target, true, now)).toEqual([
      { ...target, checkedAt: "2026-09-06T12:00:00.000Z" },
    ]);
  });

  it("未確認に戻すと記録が消える", () => {
    const records = [{ ...target, checkedAt: "2026-09-03T10:00:00Z" }];
    expect(applyReleaseCheckToggle(records, target, false, now)).toEqual([]);
  });

  it("同じリリースを二重に確認済みにしても記録は1件のまま", () => {
    const records = [{ ...target, checkedAt: "2026-09-03T10:00:00Z" }];
    expect(applyReleaseCheckToggle(records, target, true, now)).toEqual([
      { ...target, checkedAt: "2026-09-06T12:00:00.000Z" },
    ]);
  });

  it("他のリリースの記録は残す", () => {
    const other = {
      repoFullName: "guchi-apps/car-care",
      tagName: "v9.0.0",
      checkedAt: "2026-09-01T10:00:00Z",
    };
    expect(applyReleaseCheckToggle([other], target, true, now)).toEqual([
      other,
      { ...target, checkedAt: "2026-09-06T12:00:00.000Z" },
    ]);
  });
});

describe("resolveReleaseCheckLineStatus / buildReleaseCheckLineIndex（#2982）", () => {
  const lineTarget = {
    repoFullName: "guchi-apps/issue-deck",
    tagName: "v1.0.0",
    lineKey: "guchi-apps/issue-deck#100",
  };

  it("記録が無ければ未確認（null）を返す", () => {
    const index = buildReleaseCheckLineIndex([]);
    expect(resolveReleaseCheckLineStatus(lineTarget, index)).toBeNull();
  });

  it("記録があれば確認済みとして確認時刻を返す", () => {
    const index = buildReleaseCheckLineIndex([{ ...lineTarget, checkedAt: "2026-09-03T10:00:00Z" }]);
    expect(resolveReleaseCheckLineStatus(lineTarget, index)).toBe("2026-09-03T10:00:00Z");
  });

  it("記録は同じリリースの別の行へ波及しない", () => {
    const index = buildReleaseCheckLineIndex([{ ...lineTarget, checkedAt: "2026-09-03T10:00:00Z" }]);
    expect(
      resolveReleaseCheckLineStatus({ ...lineTarget, lineKey: "guchi-apps/issue-deck#101" }, index),
    ).toBeNull();
  });
});

describe("applyReleaseCheckLineToggle（#2982）", () => {
  const target = {
    repoFullName: "guchi-apps/issue-deck",
    tagName: "v1.0.0",
    lineKey: "guchi-apps/issue-deck#100",
  };
  const now = new Date("2026-09-06T12:00:00Z");

  it("確認済みにすると記録が1件増える", () => {
    expect(applyReleaseCheckLineToggle([], target, true, now)).toEqual([
      { ...target, checkedAt: "2026-09-06T12:00:00.000Z" },
    ]);
  });

  it("未確認に戻すと記録が消える", () => {
    const records = [{ ...target, checkedAt: "2026-09-03T10:00:00Z" }];
    expect(applyReleaseCheckLineToggle(records, target, false, now)).toEqual([]);
  });

  it("他の行の記録は残す", () => {
    const other = { ...target, lineKey: "guchi-apps/issue-deck#101", checkedAt: "2026-09-01T10:00:00Z" };
    expect(applyReleaseCheckLineToggle([other], target, true, now)).toEqual([
      other,
      { ...target, checkedAt: "2026-09-06T12:00:00.000Z" },
    ]);
  });
});

describe("取り直しの応答への上乗せ（#3797）", () => {
  const now = new Date("2026-10-03T00:00:00.000Z");
  const target = { repoFullName: "o/a", tagName: "v1.0.0" };

  it("取得を始める前に保存が済んでいた操作だけを手放す", () => {
    expect(isReleaseToggleUnsettled({ target, checked: true, settledSeq: null }, 5)).toBe(true);
    expect(isReleaseToggleUnsettled({ target, checked: true, settledSeq: 6 }, 5)).toBe(true);
    expect(isReleaseToggleUnsettled({ target, checked: true, settledSeq: 4 }, 5)).toBe(false);
  });

  it("取得の途中で押した「確認済み」が、押す前の記録を持った応答で消えない", () => {
    expect(
      overlayReleaseCheckToggles([], [{ target, checked: true, settledSeq: null }], now),
    ).toEqual([{ ...target, checkedAt: now.toISOString() }]);
  });

  it("取得の途中で戻した「未確認」が、応答の記録で確認済みへ戻らない", () => {
    const records = [{ ...target, checkedAt: "2026-10-01T00:00:00.000Z" }];
    expect(
      overlayReleaseCheckToggles(records, [{ target, checked: false, settledSeq: null }], now),
    ).toEqual([]);
  });

  it("応答と一致する操作は記録を差し替えない（確認時刻はサーバーの値のまま）", () => {
    const records = [{ ...target, checkedAt: "2026-10-01T00:00:00.000Z" }];
    expect(
      overlayReleaseCheckToggles(records, [{ target, checked: true, settledSeq: 9 }], now),
    ).toEqual(records);
  });

  it("行のチェックも同じく上乗せする", () => {
    const lineTarget = { ...target, lineKey: "#12" };
    const other = { ...target, lineKey: "#13", checkedAt: "2026-10-01T00:00:00.000Z" };
    expect(
      overlayReleaseCheckLineToggles(
        [other],
        [{ target: lineTarget, state: "checked", settledSeq: null }],
        now,
      ),
    ).toEqual([other, { ...lineTarget, checkedAt: now.toISOString() }]);
  });

  it("確認済みの行を「確認しない」へ変えた操作も上乗せする（#5920）", () => {
    const lineTarget = { ...target, lineKey: "#12" };
    const record = { ...lineTarget, checkedAt: "2026-10-01T00:00:00.000Z" };
    expect(
      overlayReleaseCheckLineToggles([record], [{ target: lineTarget, state: "skipped", settledSeq: null }], now),
    ).toEqual([{ ...lineTarget, checkedAt: now.toISOString(), skipped: true }]);
  });
});

describe("resolveReleaseCheckLineState（#5920）", () => {
  const lineTarget = { repoFullName: "o/r", tagName: "v1", lineKey: "#1" };
  it("記録が無ければ未確認、skipped付きなら確認しない、それ以外は確認済み", () => {
    expect(resolveReleaseCheckLineState(lineTarget, buildReleaseCheckLineIndex([]))).toBe("unchecked");
    expect(
      resolveReleaseCheckLineState(lineTarget, buildReleaseCheckLineIndex([{ ...lineTarget, checkedAt: "x" }])),
    ).toBe("checked");
    expect(
      resolveReleaseCheckLineState(
        lineTarget,
        buildReleaseCheckLineIndex([{ ...lineTarget, checkedAt: "x", skipped: true }]),
      ),
    ).toBe("skipped");
  });

  it("applyReleaseCheckLineToggleは3状態を受け、確認しないの記録にはskippedを付ける", () => {
    const now = new Date("2026-12-05T00:00:00.000Z");
    expect(applyReleaseCheckLineToggle([], lineTarget, "skipped", now)).toEqual([
      { ...lineTarget, checkedAt: now.toISOString(), skipped: true },
    ]);
    expect(applyReleaseCheckLineToggle([{ ...lineTarget, checkedAt: "x", skipped: true }], lineTarget, "unchecked", now)).toEqual([]);
  });
});
