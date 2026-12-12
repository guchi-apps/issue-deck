-- 自動公開の「開始を待つ条件」を分単位にする（#6265）。設定済みの時間は60倍して引き継ぐ
ALTER TABLE `AppSetting`
    CHANGE COLUMN `autoPublishIdleHours` `autoPublishIdleMinutes` INTEGER NOT NULL DEFAULT 180,
    CHANGE COLUMN `autoPublishStallHours` `autoPublishStallMinutes` INTEGER NOT NULL DEFAULT 60;

UPDATE `AppSetting`
    SET `autoPublishIdleMinutes` = `autoPublishIdleMinutes` * 60,
        `autoPublishStallMinutes` = `autoPublishStallMinutes` * 60;
