# Session mapping

`:agents/session` 维护 DSH Session ID → AGY conversation ID 的本地映射，并把同一 Session 的请求串行化；不同 Session 可以并发运行。

## 装配与存储

生产装配在 `src/index.ts:419-420`：`sessionMode === 'resume'` 时把 `SessionRegistry` 包在 `FileSessionStore` 上，路径由 `resolveSessionStorePath(config.sessionStorePath)` 决定；`full` 模式不读映射，Registry 退回默认的内存实现。AGY 把每条 conversation 留在磁盘上，所以映射必须是持久的：宿主重启后的下一轮可以在原 conversation 上做增量续接，而不是把整段 DSH 历史重新序列化（那会顶到输入上限并丢掉上游 prompt cache）。

`FileSessionStore` 把记录写成 JSON 文件：写入先落临时文件再 `renameSync` 原子替换；读取与写入都按 30 天 maxAge 与 `MAX_SESSION_RECORDS = 2000` 上限裁剪旧记录。`markCancelled` 只更新已有记录，不会重建被删除的绑定。

## 历史指纹与取消标记

`SessionFingerprint` 随绑定一起落盘，含 `chainHash`、`messageCount`、`tailHashes`、`pruneProjectionHash` 与 `toolResultTextLength`。`chainHash` 是 `sha256(serialize(system + messages))` 的前 16 位十六进制，覆盖 AGY 已经持有的 DSH 历史前缀；resume 时本地重算前缀指纹做比对，不等时按三态裁决。历史内容被编辑 ⇒ 丢弃绑定、用完整历史重新起会话；DSH 上下文压缩削掉最旧消息 ⇒ 保留绑定、继续走 delta——判据是 `messageCount` 严格变小且 `tailHashes`（最后至多 3 条消息的摘要）在新历史里唯一连续出现；宿主在原地裁剪 tool 结果文本 ⇒ 保留绑定、继续走 delta——判据是 `pruneProjectionHash` 与旧记录相等且 `toolResultTextLength` 严格变小；`pruneProjectionHash` 是同一窗口按「tool 结果的文本只保头尾各 256 个 UTF-16 码元、非文本块原样」投影后取 `sha256` 前 16 位，`toolResultTextLength` 是该窗口内所有 tool 结果文本的 UTF-16 码元长度之和。`pruneProjectionHash` 与 `toolResultTextLength` 只服务裁剪态、压缩态不读它们；上述三态之外的其余形态一律丢弃绑定。磁盘读入时 `admitPruneEvidence` 只放行成对且自洽的裁剪证据，不合格只丢证据、保留绑定。

用户取消时 `cancelled` 标记写入记录：上一轮输出不完整，指纹不可信，因此下一轮跳过指纹校验、保留绑定，并丢掉取消轮遗留的孤立工具结果。成功轮次会清除该标记并写入新指纹；标记只持续一轮，之后恢复常规校验。

`SessionRegistry` 不负责删除 AGY 服务器端会话，只管理本地引用；删除与清理命令是独立话题。
