// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { PublishQuestionForm } from "@/components/dashboard/publish-question-form";
import type { PublishFlow } from "@/hooks/use-publish-flow";
import type { PublishQuestionView } from "@/lib/publish-flow/types";

const question: PublishQuestionView = {
  id: "q1",
  kind: "verify_production",
  question: "動くことを確かめてください",
  detail: null,
  options: [{ key: "confirmed", label: "確認した", description: null }],
  recommendation: null,
  reason: null,
};
const flow = { busy: false, run: vi.fn() } as unknown as PublishFlow;
const view = (repositoryFullName: string) =>
  render(<PublishQuestionForm question={question} flow={flow} repositoryFullName={repositoryFullName} />);

describe("PublishQuestionForm（#6426）", () => {
  afterEach(cleanup);

  it("実機へ手で入れるアプリは、実行するコマンドを出す", () => {
    view("guchi-apps/kakitori");
    expect(screen.getByText(/install-on-iphone\.sh/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "コピー" })).toBeTruthy();
  });

  it("deploy.ymlのあるアプリには出さない", () => {
    view("guchi-apps/issue-deck");
    expect(screen.queryByRole("button", { name: "コピー" })).toBeNull();
  });
});
