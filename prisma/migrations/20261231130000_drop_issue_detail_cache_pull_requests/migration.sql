-- 対応PRの状態は写さない（#6701）。取り直せば作れる写しなので、値は捨ててよい
ALTER TABLE `IssueDetailCache` DROP COLUMN `pullRequests`;
