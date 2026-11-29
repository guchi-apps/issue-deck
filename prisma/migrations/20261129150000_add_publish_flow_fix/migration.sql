-- 新方式の公開の自動修正・質問と回答（#5714）
ALTER TABLE `DispatchJob` MODIFY `kind` ENUM('LAUNCH','INTERRUPT','KILL','INSTRUCTION','MANUAL_STEP','MANUAL_STEP_ABORT','PLAN_REVIEW','SELF_UPDATE','CODE_REVIEW','PREVIEW','REBOOT','CODEX_PAIRING','MANUAL_STEP_SESSION','PR_REVIEW','REVIEW_FIX','CHAT_TURN','RELEASE_VERIFY','RELEASE_REVIEW','REMOTE_SESSION','REMOTE_SESSION_KILL','RELEASE_FIX') NOT NULL DEFAULT 'LAUNCH';

ALTER TABLE `DispatchHost` ADD COLUMN `releaseFixCapable` BOOLEAN NULL;

ALTER TABLE `Publication` ADD COLUMN `waivedReview` BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN `reviewRetriedSha` VARCHAR(40) NULL;

CREATE TABLE `PublicationFix` (
    `id` VARCHAR(191) NOT NULL,
    `publicationId` VARCHAR(191) NOT NULL,
    `sequence` INTEGER NOT NULL,
    `status` VARCHAR(16) NOT NULL,
    `userOrdered` BOOLEAN NOT NULL DEFAULT false,
    `headSha` VARCHAR(40) NOT NULL,
    `pushBranch` VARCHAR(191) NOT NULL,
    `jobId` VARCHAR(40) NULL,
    `instruction` TEXT NOT NULL,
    `resultSha` VARCHAR(40) NULL,
    `summary` TEXT NULL,
    `budgetUsd` DOUBLE NOT NULL,
    `costUsd` DOUBLE NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `finishedAt` DATETIME(3) NULL,

    UNIQUE INDEX `PublicationFix_publicationId_sequence_key`(`publicationId`, `sequence`),
    INDEX `PublicationFix_jobId_idx`(`jobId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `PublicationQuestion` (
    `id` VARCHAR(191) NOT NULL,
    `publicationId` VARCHAR(191) NOT NULL,
    `kind` VARCHAR(24) NOT NULL,
    `headSha` VARCHAR(40) NOT NULL,
    `fixId` VARCHAR(40) NULL,
    `question` TEXT NOT NULL,
    `detail` TEXT NULL,
    `options` JSON NOT NULL,
    `recommendation` VARCHAR(40) NULL,
    `reason` TEXT NULL,
    `answerKey` VARCHAR(40) NULL,
    `answerText` TEXT NULL,
    `answeredByUserId` VARCHAR(40) NULL,
    `answeredAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `PublicationQuestion_publicationId_createdAt_idx`(`publicationId`, `createdAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `PublicationFix` ADD CONSTRAINT `PublicationFix_publicationId_fkey` FOREIGN KEY (`publicationId`) REFERENCES `Publication`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE `PublicationQuestion` ADD CONSTRAINT `PublicationQuestion_publicationId_fkey` FOREIGN KEY (`publicationId`) REFERENCES `Publication`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
