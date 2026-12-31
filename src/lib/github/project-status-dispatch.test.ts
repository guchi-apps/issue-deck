import { describe, expect, it } from "vitest";

import { isDispatchedStatusKey } from "@/lib/github/project-status-dispatch";

describe("isDispatchedStatusKey", () => {
  it("起動によってのみ到達する段階だけtrue", () => {
    expect(isDispatchedStatusKey("planning")).toBe(true);
    expect(isDispatchedStatusKey("implementation")).toBe(true);
  });

  it("PRのイベントで進む段階・未着手はfalse", () => {
    expect(isDispatchedStatusKey("ready")).toBe(false);
    expect(isDispatchedStatusKey("develop-pr")).toBe(false);
    expect(isDispatchedStatusKey("develop")).toBe(false);
    expect(isDispatchedStatusKey("release")).toBe(false);
    expect(isDispatchedStatusKey("done")).toBe(false);
  });
});
