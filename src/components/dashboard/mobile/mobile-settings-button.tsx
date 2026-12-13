"use client";

import { Settings } from "lucide-react";
import { createContext, useContext } from "react";

export const MobileSettingsContext = createContext<(() => void) | null>(null);

export function MobileSettingsButton({ onClick }: { onClick?: () => void }) {
  const openSettings = useContext(MobileSettingsContext);
  const handleClick = onClick ?? openSettings;
  if (!handleClick) return null;
  return (
    <button type="button" onClick={handleClick} title="設定" aria-label="設定"
      className="flex size-11 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground">
      <Settings className="size-5" />
    </button>
  );
}
