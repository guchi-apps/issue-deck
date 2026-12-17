import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// #6374: 歯車は各画面のヘッダーへ一括で足されたが、Issue詳細には出さない
describe("mobile-issue-detail の設定アイコン（#6374）", () => {
  it("ヘッダーに設定ボタンを置かない", () => {
    const source = readFileSync(join(__dirname, "mobile-issue-detail.tsx"), "utf8");
    expect(source).not.toContain("MobileSettingsButton");
    expect(source).not.toContain("mobile-settings-button");
  });
});
