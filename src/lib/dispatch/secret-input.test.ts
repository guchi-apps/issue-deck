import { describe, expect, it } from "vitest";

import { parseSessionInstruction } from "@/lib/dispatch/dispatch-job";
import {
  describeSecretInputFailure,
  isOwnSecretItem,
  manifestReferences,
  parseSecretInputFailure,
  parseSecretRef,
  resolveSecretManifestEntry,
  SECRET_CANCELED_INSTRUCTION,
  SECRET_REGISTERED_INSTRUCTION,
  validateSecretValue,
} from "@/lib/dispatch/secret-input";

const MANIFEST = [
  "# KEY\tSCOPE",
  "SAMPLE_API_KEY\trepo\tsecret\tSAMPLE_API_KEY\top://apps/sample/api-key",
  "PUBLIC_URL\trepo\tvar\tPUBLIC_URL\top://apps/sample/url",
  "ORG_KEY\tinherit\tsecret\tORG_KEY\t-",
  "SHARED_A\trepo\tsecret\tSHARED_A\top://apps/sample/shared",
  "SHARED_B\trepo\tsecret\tSHARED_B\top://apps/Sample/shared?attribute=x",
  "NAME_A\trepo\tsecret\tSAME_NAME\top://apps/sample/name-a",
  "NAME_B\trepo\tsecret\tSAME_NAME\top://apps/sample/name-b",
  "RESERVED\trepo\tsecret\tGITHUB_X\top://apps/sample/reserved",
  "SECTIONED\trepo\tsecret\tSECTIONED\top://apps/sample/section/field",
].join("\n");

describe("resolveSecretManifestEntry", () => {
  it("repoのsecretの行から登録先を引く", () => {
    expect(resolveSecretManifestEntry(MANIFEST, "SAMPLE_API_KEY")).toEqual({
      ok: true,
      entry: { opReference: "op://apps/sample/api-key", githubName: "SAMPLE_API_KEY" },
    });
  });

  it.each(["MISSING", "PUBLIC_URL", "ORG_KEY", "SHARED_A", "SHARED_B", "NAME_A", "NAME_B", "RESERVED", "SECTIONED"])(
    "%s は断る",
    (key) => {
      expect(resolveSecretManifestEntry(MANIFEST, key).ok).toBe(false);
    },
  );
});

describe("共有値の判定", () => {
  it("アプリ自身の項目だけを自分のものとみなす", () => {
    expect(isOwnSecretItem("op://apps/MyApp/key", "guchi-apps/myapp")).toBe(true);
    expect(isOwnSecretItem("op://apps/Server/host", "guchi-apps/myapp")).toBe(false);
  });

  it("大文字小文字と変換指定の違いを無視して参照を見つける", () => {
    expect(manifestReferences(MANIFEST, "op://apps/SAMPLE/api-key")).toBe(true);
    expect(manifestReferences(MANIFEST, "op://apps/sample/shared")).toBe(true);
    expect(manifestReferences(MANIFEST, "op://apps/sample/other")).toBe(false);
  });
});

describe("入力の検証", () => {
  it("改行・制御文字・前後の空白・空を断り、理由に値を含めない", () => {
    for (const value of ["", "secret-x\n", "a\tsecret-x", " secret-x", undefined]) {
      const result = validateSecretValue(value);
      expect(result.ok).toBe(false);
      expect(JSON.stringify(result)).not.toContain("secret-x");
    }
    expect(validateSecretValue("a b=c$`'\"")).toEqual({ ok: true, value: "a b=c$`'\"" });
  });

  it("ブランチ名の形を絞る", () => {
    expect(parseSecretRef("issue-1")).toBe("issue-1");
    expect(parseSecretRef("../x")).toBeNull();
    expect(parseSecretRef("a b")).toBeNull();
  });

  it("知らない失敗の語は、そのまま出さず既定の文言にする", () => {
    expect(parseSecretInputFailure("secret-x")).toBe("unknown");
    expect(parseSecretInputFailure("toString")).toBe("unknown");
    expect(describeSecretInputFailure("secret-x")).toBe("登録できませんでした。");
  });

  it("固定の1行は、追加指示として送れる形になっている", () => {
    expect(parseSessionInstruction(SECRET_REGISTERED_INSTRUCTION)).toBe(SECRET_REGISTERED_INSTRUCTION);
    expect(parseSessionInstruction(SECRET_CANCELED_INSTRUCTION)).toBe(SECRET_CANCELED_INSTRUCTION);
  });
});
