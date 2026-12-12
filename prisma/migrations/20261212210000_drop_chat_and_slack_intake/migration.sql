-- 廃止したChat・Slack起案のテーブルを削除する（#6231。コードは#6224で撤去済み）。
-- 外部キーを先に外し、子テーブルから順に落とす。

-- DropForeignKey
ALTER TABLE `ChatRun` DROP FOREIGN KEY `ChatRun_conversationId_fkey`;

-- DropForeignKey
ALTER TABLE `ChatMessage` DROP FOREIGN KEY `ChatMessage_conversationId_fkey`;

-- DropForeignKey
ALTER TABLE `ChatConversation` DROP FOREIGN KEY `ChatConversation_userId_fkey`;

-- DropTable
DROP TABLE `ChatRun`;

-- DropTable
DROP TABLE `ChatMessage`;

-- DropTable
DROP TABLE `ChatConversation`;

-- DropTable
DROP TABLE `SlackIntakeRequest`;

-- DropTable
DROP TABLE `SlackProcessedEvent`;
