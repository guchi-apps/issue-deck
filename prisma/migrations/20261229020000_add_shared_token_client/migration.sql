-- 共有トークンAPIの利用元ごとの鍵（#6617）。鍵はハッシュだけを持つ。
CREATE TABLE `SharedTokenClient` (
    `id` VARCHAR(191) NOT NULL,
    `consumer` VARCHAR(100) NOT NULL,
    `keyHash` CHAR(64) NOT NULL,
    `readableNames` JSON NOT NULL,
    `writableNames` JSON NOT NULL,
    `lastUsedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `SharedTokenClient_consumer_key`(`consumer`),
    UNIQUE INDEX `SharedTokenClient_keyHash_key`(`keyHash`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- 利用元ごとの鍵で呼ばれたかを残し、共通の鍵を使い続けている利用元を画面で確かめられるようにする。
ALTER TABLE `SharedTokenUsage` ADD COLUMN `viaClientKey` BOOLEAN NOT NULL DEFAULT false;
