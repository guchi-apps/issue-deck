-- 秘密値の入力の依頼（#6452）
CREATE TABLE `SecretInputRequest` (
    `id` VARCHAR(191) NOT NULL,
    `repositoryFullName` VARCHAR(191) NOT NULL,
    `issueNumber` INTEGER NOT NULL,
    `key` VARCHAR(100) NOT NULL,
    `purpose` VARCHAR(300) NOT NULL,
    `commitSha` VARCHAR(40) NOT NULL,
    `opReference` VARCHAR(500) NOT NULL,
    `githubName` VARCHAR(100) NOT NULL,
    `status` VARCHAR(20) NOT NULL DEFAULT 'waiting',
    `activeKey` VARCHAR(191) NULL,
    `failureKind` VARCHAR(40) NULL,
    `replaceExisting` BOOLEAN NOT NULL DEFAULT false,
    `encryptedValue` TEXT NULL,
    `valueExpiresAt` DATETIME(3) NULL,
    `jobId` VARCHAR(191) NULL,
    `submittedByUserId` VARCHAR(191) NULL,
    `registeredAt` DATETIME(3) NULL,
    `notifyJobId` VARCHAR(191) NULL,
    `notifiedAt` DATETIME(3) NULL,
    `notifyFailure` VARCHAR(500) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `SecretInputRequest_activeKey_key`(`activeKey`),
    UNIQUE INDEX `SecretInputRequest_jobId_key`(`jobId`),
    INDEX `SecretInputRequest_repositoryFullName_issueNumber_idx`(`repositoryFullName`, `issueNumber`),
    INDEX `SecretInputRequest_status_idx`(`status`),
    INDEX `SecretInputRequest_notifyJobId_idx`(`notifyJobId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- 登録のジョブ種別と、それを実行できるホストの申告
ALTER TABLE `DispatchJob` MODIFY `kind` ENUM('LAUNCH','INTERRUPT','KILL','INSTRUCTION','MANUAL_STEP','MANUAL_STEP_ABORT','PLAN_REVIEW','SELF_UPDATE','CODE_REVIEW','PREVIEW','REBOOT','CODEX_PAIRING','MANUAL_STEP_SESSION','PR_REVIEW','REVIEW_FIX','CHAT_TURN','RELEASE_VERIFY','RELEASE_REVIEW','REMOTE_SESSION','REMOTE_SESSION_KILL','RELEASE_FIX','IOS_WIDGET_SNAPSHOT','SECRET_PROVISION') NOT NULL DEFAULT 'LAUNCH';

ALTER TABLE `DispatchHost` ADD COLUMN `secretProvisionCapable` BOOLEAN NULL;
