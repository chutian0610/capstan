# Run 以启动时的 Flow 快照执行

daemon 是常驻进程,flow.yml 随时可改;一个跑了几小时的 Run 中途遇上 YML 变更,若按「最新定义」执行,Stage 间的衔接语义不确定(改了 Stage 列表怎么办?),且续跑/重试可能静默换语义。决定:**Run 启动时把解析后的 Flow 定义快照进 SQLite**,执行、续跑、重试一律以快照为准;改包只影响之后新启动的 Run(reject 重跑是全新 Run,自然用新版)。

Considered Options: 执行中实时读最新 YML——语义不确定,Stage 序列中途变化无法解释。
