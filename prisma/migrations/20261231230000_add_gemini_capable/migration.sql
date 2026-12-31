ALTER TABLE "DispatchHost" ADD COLUMN "geminiCapable" BOOLEAN;
ALTER TABLE "DispatchSession" ADD COLUMN "agent" TEXT;
ALTER TABLE "AppSetting" ADD COLUMN "geminiDispatchPauseReason" TEXT;
