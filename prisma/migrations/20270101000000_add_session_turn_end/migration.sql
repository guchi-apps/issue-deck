-- AlterTable
ALTER TABLE `DispatchSession` ADD COLUMN `turnEndCheckedAt` DATETIME(3) NULL,
    ADD COLUMN `turnEndExcerpt` TEXT NULL,
    ADD COLUMN `turnEndedAt` DATETIME(3) NULL;

-- CreateIndex
CREATE INDEX `DispatchSession_turnEndCheckedAt_turnEndedAt_idx` ON `DispatchSession`(`turnEndCheckedAt`, `turnEndedAt`);
