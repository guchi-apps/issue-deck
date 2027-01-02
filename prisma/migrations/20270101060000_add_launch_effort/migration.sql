ALTER TABLE `DispatchJob` ADD COLUMN `effort` VARCHAR(16) NULL;
ALTER TABLE `NightlyRunEntry` ADD COLUMN `effort` VARCHAR(16) NULL;
ALTER TABLE `SessionDependencyWait` ADD COLUMN `suspendedEffort` VARCHAR(16) NULL;
