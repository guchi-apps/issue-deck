// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import { CopyValueField } from "@/components/dashboard/settings/copy-value-field";

afterEach(cleanup);

it("1回押すと値をコピーし、コピーできたことを出す", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  render(<CopyValueField value="dummy-value" label="発行した鍵" />);
  fireEvent.click(screen.getByRole("button", { name: "コピー" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "コピーしました" })).toBeTruthy());
  expect(writeText).toHaveBeenCalledWith("dummy-value");
});
