-- 本番へ反映済みで残作業があるIssueを分けて表示する（#6257）
ALTER TABLE `Issue`
    ADD COLUMN `releaseLeftover` VARCHAR(191) NULL;
