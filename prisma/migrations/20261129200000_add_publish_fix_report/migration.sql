-- 全体レビューの免除を候補に紐付け、自動修正の終了報告を保存する（#5744）
ALTER TABLE `Publication` ADD COLUMN `waivedReviewTarget` VARCHAR(81) NULL;
ALTER TABLE `PublicationFix` ADD COLUMN `report` JSON NULL;
