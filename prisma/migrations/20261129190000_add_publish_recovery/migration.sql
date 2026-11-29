-- 新方式の公開の本番復旧（#5715）。修正だけの公開と、前の版へ戻すデプロイの記録
ALTER TABLE `Publication` ADD COLUMN `kind` VARCHAR(16) NOT NULL DEFAULT 'release',
    ADD COLUMN `originPublicationId` VARCHAR(40) NULL,
    ADD COLUMN `rollbackTag` VARCHAR(64) NULL,
    ADD COLUMN `rollbackRequestedAt` DATETIME(3) NULL;
