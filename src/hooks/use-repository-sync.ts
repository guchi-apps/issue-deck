"use client";

import { createSyncStore } from "@/hooks/sync-store";

export const useRepositorySync = createSyncStore("/api/sync/repositories").useSync;
