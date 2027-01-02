import { describe, expect, it } from "vitest";

import {
  CHECK_FLOW_KIND_LABEL,
  resolveCheckFlowIssueKind,
} from "@/components/dashboard/check-flow/check-flow-issue-summary";

const base = {
  questionPending: false,
  planPending: false,
  commandPending: false,
  secretPending: false,
  permissionPending: false,
  mergePending: false,
  reason: null,
};

describe("resolveCheckFlowIssueKind（#6815）", () => {
  it("途中PR反映・再openは「公開後の作業」として「公開後の確認」と区別する", () => {
    const interim = resolveCheckFlowIssueKind({ ...base, leftoverReason: "interim" });
    const reopened = resolveCheckFlowIssueKind({ ...base, leftoverReason: "reopened" });
    expect(interim).toBe("leftoverWork");
    expect(reopened).toBe("leftoverWork");
    expect(CHECK_FLOW_KIND_LABEL[interim]).toBe("公開後の作業");
    expect(CHECK_FLOW_KIND_LABEL[reopened]).toBe("公開後の作業");
  });

  it("動作の確認のみは「公開後の確認」になる", () => {
    const verify = resolveCheckFlowIssueKind({ ...base, leftoverReason: "verification" });
    expect(verify).toBe("leftover");
    expect(CHECK_FLOW_KIND_LABEL[verify]).toBe("公開後の確認");
  });
});
