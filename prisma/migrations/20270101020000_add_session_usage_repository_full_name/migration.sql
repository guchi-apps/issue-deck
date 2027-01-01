-- AlterTable
ALTER TABLE `SessionUsage` ADD COLUMN `repositoryFullName` VARCHAR(191) NULL;

-- CreateIndex
CREATE INDEX `SessionUsage_repositoryFullName_issueNumber_idx` ON `SessionUsage`(`repositoryFullName`, `issueNumber`);
