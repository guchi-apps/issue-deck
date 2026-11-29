-- 新方式の公開で利用者が選んだ版の上げ方（#5715）。NULLは版上げworkflowの自動判定
ALTER TABLE `Publication` ADD COLUMN `bumpKind` VARCHAR(8) NULL;
