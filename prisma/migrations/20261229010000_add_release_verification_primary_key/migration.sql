-- 20261010130500_release_verificationで抜けていた主キーを足し、schema.prismaの@idにそろえる（#6592）。
-- AlterTable
ALTER TABLE `ReleaseVerification` ADD PRIMARY KEY (`id`);
