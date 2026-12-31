-- GitHub Projectsで進捗を管理していた頃の列を撤去する(#6674)。進捗の正はprojectStatus列(#6670)
ALTER TABLE `Issue` DROP COLUMN `projectItemId`;
