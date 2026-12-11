-- AlterTable
-- LOGIN見送り（#6181）で止まっているセッション名をJSON配列で保存する。既存行はNULLのまま。
ALTER TABLE `DispatchHost`
    ADD COLUMN `launchHoldSessions` TEXT NULL;
