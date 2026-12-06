/** 公開画面に出すMac検証の状態（#6066）。記録を読むだけで、検証は起動しない */
import { db } from "@/lib/db";
import {
  describeReleaseMac,
  listReleaseMacRows,
  MAC_STATE_DISPLAY,
  type ReleaseMacSection,
} from "@/lib/release-mac-verification";
import { parseReleaseProgress } from "@/lib/release-verification-progress";
import { getReleaseVerificationConfig } from "@/lib/release-verification-config";

/** 現在の対象（base・head）のMac検証。統合検証ジョブの今の工程がMacなら「実行中」 */
export async function loadPublishMac(
  repositoryFullName: string,
  prNumber: number,
  current: { baseSha: string; headSha: string },
): Promise<ReleaseMacSection> {
  const [rows, job] = await Promise.all([
    listReleaseMacRows(repositoryFullName, prNumber),
    db.dispatchJob.findFirst({
      where: {
        repositoryFullName,
        prNumber,
        baseSha: current.baseSha,
        headSha: current.headSha,
        kind: "RELEASE_VERIFY",
        status: { in: ["QUEUED", "CLAIMED", "RUNNING"] },
      },
      orderBy: { createdAt: "desc" },
      select: { progress: true },
    }),
  ]);
  const runningNow = parseReleaseProgress("integration", job?.progress)?.step === "mac";
  return describeReleaseMac({
    current,
    rows,
    runningNow,
    configured: getReleaseVerificationConfig(repositoryFullName).macBuildCheck === true,
  });
}

/** 全体レビューの失敗理由が、Macでのビルド・実機動作に触れているか */
export function mentionsMacBuild(text: string): boolean {
  return /Mac|Xcode|iOS|Swift|pbxproj|未ビルド/.test(text);
}

/** 質問の本文に添える1行 */
export function describeMacLine(mac: ReleaseMacSection): string {
  const label = MAC_STATE_DISPLAY[mac.state].state;
  return `Mac検証: ${label}${mac.reason ? `（${mac.reason}）` : ""}${mac.state === "passed" ? "" : "。成功とは扱いません"}`;
}
