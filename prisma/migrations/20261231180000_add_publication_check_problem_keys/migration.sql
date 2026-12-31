-- 公開の点検で見つかった指摘の識別子。自動修正を続けるかの判定に使う（#6705）
ALTER TABLE `PublicationCheck` ADD COLUMN `problemKeys` JSON NULL;
