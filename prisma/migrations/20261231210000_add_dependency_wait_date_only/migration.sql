-- 依存先を持たない日付待ち（#6742）。依存先の3列をNULL許容にする
ALTER TABLE `SessionDependencyWait` MODIFY COLUMN `depRepository` VARCHAR(191) NULL,
    MODIFY COLUMN `depNumber` INT NULL,
    MODIFY COLUMN `depKind` VARCHAR(8) NULL;
