// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { ReleaseJourneyInline } from "@/components/dashboard/release-journey";
import type { JourneyStepKey, ReleaseJourney } from "@/lib/release-journey";

afterEach(() => cleanup());

const KEYS: JourneyStepKey[] = ["create", "verify", "merge", "deploy"];

function journey(key: JourneyStepKey, overrides: Partial<ReleaseJourney>): ReleaseJourney {
  return {
    candidateLabel: "v1.2.3",
    version: null,
    steps: KEYS.map((k) => ({ key: k, label: k, state: k === key ? "user" : "todo", status: null, title: null })),
    done: 0,
    total: 4,
    headline: { key, label: "", tone: "user", title: null },
    owner: "user",
    attention: null,
    others: [],
    ...overrides,
  };
}

describe("本番リリースの工程の1行", () => {
  it("人の番は担当チップに承認を文言で添え、読み上げにも含める（#5099）", () => {
    render(
      <ReleaseJourneyInline
        journey={journey("merge", {
          headline: { key: "merge", label: "mainへマージ待ち", tone: "user", title: null },
          attention: "approval",
        })}
      />,
    );
    const chip = screen.getByTestId("release-journey-owner");
    expect(chip.textContent).toBe("担当: あなた、承認");
    expect(chip.dataset.attention).toBe("approval");
    expect(screen.getByRole("img", { name: /mainへマージ待ち（担当: あなた、承認）/ })).toBeTruthy();
  });

  it("自動担当のバッジは出さず、工程名と並行する工程を出す（#5197）", () => {
    render(
      <ReleaseJourneyInline
        journey={journey("verify", {
          headline: { key: "verify", label: "CI実行中", tone: "running", title: null },
          owner: "auto",
          others: ["デプロイ待ち"],
        })}
      />,
    );
    expect(screen.queryByTestId("release-journey-owner")).toBeNull();
    expect(screen.getByText("CI実行中")).toBeTruthy();
    expect(screen.getByText("＋デプロイ待ち")).toBeTruthy();
  });
});
