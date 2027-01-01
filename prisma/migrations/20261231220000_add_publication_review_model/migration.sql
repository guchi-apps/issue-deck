-- 公開ごとに選んだ全体レビューのAI（#6788）
ALTER TABLE `Publication` ADD COLUMN `reviewModel` VARCHAR(64) NULL;
