# 资产在文件系统与 git,运行记录在 SQLite

「资产是用户的,状态是工作台的」需要落到具体归属:哪些东西进 git、哪些进 DB。决定:**Asset 与其 frontmatter(含 SM-2 到期时间/间隔)是文件本体**,随 commit gate 进 git;**复习题、作答与自评记录、Run 历史、调度状态** 不是资产,持久化在 SQLite,不进 git。复习题无出处指纹,天然不应过出处门禁。

Considered Options: 复习历史写进条目 frontmatter——污染知识条目、git diff 噪音大、且复习题本身不是知识。
