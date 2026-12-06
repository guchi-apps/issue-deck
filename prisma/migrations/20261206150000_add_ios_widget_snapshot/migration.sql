-- iOSウィジェットをMacで実際に描画した画像（#6025）
CREATE TABLE `IosWidgetSnapshot` (
    `id` VARCHAR(191) NOT NULL,
    `repositoryId` VARCHAR(191) NOT NULL,
    `featureHash` CHAR(64) NOT NULL,
    `surface` VARCHAR(32) NOT NULL,
    `png` MEDIUMBLOB NOT NULL,
    `width` INTEGER NOT NULL,
    `height` INTEGER NOT NULL,
    `commitSha` CHAR(40) NOT NULL,
    `sourceHash` CHAR(64) NOT NULL,
    `jobId` VARCHAR(191) NOT NULL,
    `capturedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `IosWidgetSnapshot_repositoryId_featureHash_surface_key`(`repositoryId`, `featureHash`, `surface`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `IosWidgetSnapshot` ADD CONSTRAINT `IosWidgetSnapshot_repositoryId_fkey` FOREIGN KEY (`repositoryId`) REFERENCES `Repository`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- 書き出しのジョブ種別と、それを実行できるホストの申告
ALTER TABLE `DispatchJob` MODIFY `kind` ENUM('LAUNCH','INTERRUPT','KILL','INSTRUCTION','MANUAL_STEP','MANUAL_STEP_ABORT','PLAN_REVIEW','SELF_UPDATE','CODE_REVIEW','PREVIEW','REBOOT','CODEX_PAIRING','MANUAL_STEP_SESSION','PR_REVIEW','REVIEW_FIX','CHAT_TURN','RELEASE_VERIFY','RELEASE_REVIEW','REMOTE_SESSION','REMOTE_SESSION_KILL','RELEASE_FIX','IOS_WIDGET_SNAPSHOT') NOT NULL DEFAULT 'LAUNCH';

ALTER TABLE `DispatchHost` ADD COLUMN `iosWidgetSnapshotCapable` BOOLEAN NULL;
