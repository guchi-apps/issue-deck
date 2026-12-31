-- 依存待ちのセッションを閉じ、条件成立で起こし直すための記録（#6690）
ALTER TABLE `SessionDependencyWait` ADD COLUMN `registeredAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    ADD COLUMN `suspendedAt` DATETIME(3) NULL,
    ADD COLUMN `suspendedHost` VARCHAR(191) NULL,
    ADD COLUMN `suspendedClaudeModel` VARCHAR(64) NULL;
