-- AlterTable
ALTER TABLE `DispatchSession` ADD COLUMN `interruptedDetail` VARCHAR(200) NULL,
    ADD COLUMN `interruptedEscalationPending` BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN `notStartedEscalationPending` BOOLEAN NOT NULL DEFAULT false;
