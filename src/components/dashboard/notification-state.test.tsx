// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { NotificationProvider } from "@/components/dashboard/notification-state";
import type { ConnectedRepository } from "@/types/repository";

const useRepositoryReleaseStatusesMock = vi.fn((_enabled: boolean) => ({
  data: null,
  error: false,
  refetch: vi.fn(),
}));

vi.mock("@/hooks/use-repository-release-statuses", () => ({
  useRepositoryReleaseStatuses: (enabled: boolean) => useRepositoryReleaseStatusesMock(enabled),
}));
vi.mock("@/hooks/use-release-unchecked-count", () => ({
  useReleaseUncheckedCount: () => ({ count: null, refetch: vi.fn() }),
}));

function repository(overrides: Partial<ConnectedRepository> = {}): ConnectedRepository {
  return {
    fullName: "example/app",
    hidden: false,
    hasClaudeWorkflow: false,
    releaseCheckSince: null,
    ...overrides,
  } as ConnectedRepository;
}

describe("NotificationProvider リリース状況の取得条件", () => {
  beforeEach(() => useRepositoryReleaseStatusesMock.mockClear());
  afterEach(cleanup);

  // #1727。`claude-issue-dispatch.yml`の有無では絞らない
  it("無人実行を入れていないリポジトリだけでも取りに行く", () => {
    render(
      <NotificationProvider repositories={[repository()]}>
        <div />
      </NotificationProvider>,
    );

    expect(useRepositoryReleaseStatusesMock).toHaveBeenLastCalledWith(true);
  });

  it("連携リポジトリが無ければ取りに行かない", () => {
    render(
      <NotificationProvider repositories={[]}>
        <div />
      </NotificationProvider>,
    );

    expect(useRepositoryReleaseStatusesMock).toHaveBeenLastCalledWith(false);
  });
});
