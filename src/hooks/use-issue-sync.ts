"use client";

import { createSyncStore } from "@/hooks/sync-store";

export const useIssueSync = createSyncStore("/api/sync/issues").useSync;
