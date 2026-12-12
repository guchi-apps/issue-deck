"use client";

import { ShieldAlert } from "lucide-react";

import type { PrivacyPrecheckResult } from "@/hooks/use-privacy-precheck";
import { privacyTermCategoryLabel } from "@/lib/privacy/match";

/**
 * 起票前の点検で該当したときの警告（#6212）。**作成は止めない**——直すか、承知のうえで
 * そのまま作成するかは書き手が決める（誤検知で作業を止めないため）。
 */
export function PrivacyPrecheckWarning({ result }: { result: PrivacyPrecheckResult | null }) {
  if (!result?.isPublic || !result.hit) return null;
  return (
    <div
      role="status"
      className="flex gap-2 rounded-md border border-amber-300 bg-amber-50 p-2.5 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200"
    >
      <ShieldAlert className="mt-0.5 size-4 shrink-0" />
      <div className="flex min-w-0 flex-col gap-1">
        <p className="font-medium">
          公開リポジトリです。勤務先など伏せたい情報が含まれていないか確認してください（このまま作成することもできます）
        </p>
        {result.termMatches.map((match) => (
          <p key={match.termId} className="break-all">
            <span className="mr-1 font-medium">{privacyTermCategoryLabel(match.category)}:</span>
            {match.excerpt}
          </p>
        ))}
        {result.termMatches.length === 0 && result.aiProbability !== null && (
          <p>
            勤務先や個人を推測できる記述がある可能性があります（AIの判定 {Math.round(result.aiProbability * 100)}%）
          </p>
        )}
      </div>
    </div>
  );
}
