-- 廃止した旧リリース方式と外部エージェント向けAPIのテーブルを削除する（#6583。コードは#6550で削除済み）。
-- 外部キーを先に外し、子テーブルから順に落とす。

-- DropForeignKey
ALTER TABLE `ReleaseCandidateRevision` DROP FOREIGN KEY `ReleaseCandidateRevision_candidateId_fkey`;

-- DropForeignKey
ALTER TABLE `ReleaseCandidateFinalization` DROP FOREIGN KEY `ReleaseCandidateFinalization_candidateId_fkey`;

-- DropForeignKey
ALTER TABLE `ReleaseVersionReservation` DROP FOREIGN KEY `ReleaseVersionReservation_candidateId_fkey`;

-- DropForeignKey
ALTER TABLE `ReleasePublishApproval` DROP FOREIGN KEY `ReleasePublishApproval_candidateId_fkey`;

-- DropForeignKey
ALTER TABLE `ReleaseProductionCheck` DROP FOREIGN KEY `ReleaseProductionCheck_candidateId_fkey`;

-- DropTable
DROP TABLE `DeployRecoverySeries`;

-- DropTable
DROP TABLE `ReleaseCompletionRun`;

-- DropTable
DROP TABLE `ReleasePushNotice`;

-- DropTable
DROP TABLE `ReleasePreparationFailure`;

-- DropTable
DROP TABLE `ReleaseFixSeries`;

-- DropTable
DROP TABLE `ReleaseFixInternalRound`;

-- DropTable
DROP TABLE `ReleaseFixFinding`;

-- DropTable
DROP TABLE `ReleaseFixInternalSession`;

-- DropTable
DROP TABLE `ReleaseRebuildRequest`;

-- DropTable
DROP TABLE `ReleaseRebuildEvent`;

-- DropTable
DROP TABLE `ReleaseRebuildHistoryCutoff`;

-- DropTable
DROP TABLE `ReleaseCandidateRevision`;

-- DropTable
DROP TABLE `ReleaseCandidateFinalization`;

-- DropTable
DROP TABLE `ReleasePublishApproval`;

-- DropTable
DROP TABLE `ReleaseVersionReservation`;

-- DropTable
DROP TABLE `ReleaseProductionCheck`;

-- DropTable
DROP TABLE `ReleaseCandidate`;

-- DropTable
DROP TABLE `ReleaseVersionEndpoint`;

-- DropTable
DROP TABLE `ReleaseReviewDecision`;

-- DropTable
DROP TABLE `ReleaseReviewNote`;

-- DropTable
DROP TABLE `ReleaseReviewRecommendation`;

-- DropTable
DROP TABLE `ReviewAgentToken`;

-- DropTable
DROP TABLE `ReviewAgentAuditLog`;

-- DropTable
DROP TABLE `ReviewAgentIdempotency`;
