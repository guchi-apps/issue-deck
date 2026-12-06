import { describe, expect, it } from "vitest";

import { getWebviewIosRepository } from "@/lib/webview-ios-repos";

describe("getWebviewIosRepository", () => {
  it("旧名（myroom）でも新名（kurashio）と同じ内容を返す", () => {
    expect(getWebviewIosRepository("guchi-apps/myroom")).toBe(
      getWebviewIosRepository("guchi-apps/kurashio"),
    );
  });

  it("kurashioはWebView型のiOSアプリを持つリポジトリとして返す", () => {
    const repo = getWebviewIosRepository("guchi-apps/kurashio");
    expect(repo).not.toBeNull();
    expect(repo?.appLabel).toBe("kurashio");
    expect(repo?.xcodeProjectPath).toBe("ios/Kurashio.xcodeproj");
    expect(repo?.command).toContain("git switch develop");
    expect(repo?.command).toContain("open ios/Kurashio.xcodeproj");
  });

  it("yoteiflowもWebView型のiOSアプリを持つリポジトリとして返す", () => {
    const repo = getWebviewIosRepository("guchi-apps/yoteiflow");
    expect(repo?.appLabel).toBe("yoteiflow");
    expect(repo?.xcodeProjectPath).toBe("ios/YoteiFlow.xcodeproj");
    expect(repo?.command).toContain("cd ~/apps/yoteiflow");
    expect(repo?.command).toContain("open ios/YoteiFlow.xcodeproj");
  });

  it("aide・morrowもWebView型のiOSアプリを持つリポジトリとして返す", () => {
    const aide = getWebviewIosRepository("guchi-apps/aide");
    expect(aide?.xcodeProjectPath).toBe("ios/AIDEios.xcodeproj");
    expect(aide?.command).toContain("open ios/AIDEios.xcodeproj");
    const morrow = getWebviewIosRepository("guchi-apps/morrow");
    expect(morrow?.xcodeProjectPath).toBe("ios/Morrow.xcodeproj");
    expect(morrow?.command).toContain("cd ~/apps/morrow");
  });

  it("status-hubもWebView型のiOSアプリを持つリポジトリとして返す（#6087）", () => {
    const repo = getWebviewIosRepository("guchi-apps/status-hub");
    expect(repo?.xcodeProjectPath).toBe("ios/StatusHub.xcodeproj");
    expect(repo?.command).toContain("cd ~/apps/status-hub");
  });

  it("表に無いリポジトリはnull", () => {
    expect(getWebviewIosRepository("guchi-apps/vps")).toBeNull();
    expect(getWebviewIosRepository("guchi-apps/aide-ios")).toBeNull();
  });

  it("issue-deck自身も配布状態表示の対象として返す（#3846）", () => {
    const repo = getWebviewIosRepository("guchi-apps/issue-deck");
    expect(repo?.appLabel).toBe("issue-deck");
    expect(repo?.xcodeProjectPath).toBe("ios/IssueDeck.xcodeproj");
    expect(repo?.command).toContain("cd ~/apps/issue-deck");
    expect(repo?.command).toContain("open ios/IssueDeck.xcodeproj");
  });

  it("work-relayもWebView型のiOSアプリを持つリポジトリとして返す（#5140）", () => {
    const repo = getWebviewIosRepository("guchi-apps/work-relay");
    expect(repo?.appLabel).toBe("work-relay");
    expect(repo?.xcodeProjectPath).toBe("ios/WorkRelay.xcodeproj");
    expect(repo?.command).toContain("cd ~/apps/work-relay");
    expect(repo?.command).toContain("open ios/WorkRelay.xcodeproj");
    expect(repo?.launchUrl).toBe("https://research-desk.gucchii.com/");
  });

  it("asset-managerもWebView型のiOSアプリを持つリポジトリとして返す（#5259）", () => {
    const repo = getWebviewIosRepository("guchi-apps/asset-manager");
    expect(repo?.appLabel).toBe("asset-manager");
    expect(repo?.xcodeProjectPath).toBe("ios/AssetManager.xcodeproj");
    expect(repo?.command).toContain("cd ~/apps/asset-manager");
    expect(repo?.command).toContain("open ios/AssetManager.xcodeproj");
    expect(repo?.launchUrl).toBe("https://asset.gucchii.com/");
  });

  it("car-careもWebView型のiOSアプリを持つリポジトリとして返す（#5982）", () => {
    const repo = getWebviewIosRepository("guchi-apps/car-care");
    expect(repo?.appLabel).toBe("car-care");
    expect(repo?.xcodeProjectPath).toBe("ios/CarCare.xcodeproj");
    expect(repo?.command).toContain("cd ~/apps/car-care");
    expect(repo?.command).toContain("open ios/CarCare.xcodeproj");
    expect(repo?.launchUrl).toBe("https://car.gucchii.com/");
  });

  it("リリース通知の起動用URLは各アプリの本番ドメイン上のHTTPS（#5049）", () => {
    expect(getWebviewIosRepository("guchi-apps/yoteiflow")?.launchUrl).toBe("https://dayspan.gucchii.com/calendar");
    for (const name of ["kurashio", "yoteiflow", "aide", "morrow", "issue-deck", "work-relay", "asset-manager"]) {
      expect(getWebviewIosRepository(`guchi-apps/${name}`)?.launchUrl).toMatch(/^https:\/\/[a-z-]+\.gucchii\.com\//);
    }
    // issue-deck自身もトップページを持つ（通知の「リリースノート」をやめて「アプリを開く」にした。#5063）
    expect(getWebviewIosRepository("guchi-apps/issue-deck")?.launchUrl).toBe("https://issuedeck.gucchii.com/");
  });
});
