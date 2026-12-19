<!-- synced-with: 0957905 -->

# 自部署后端契约冻结

这份文档用于冻结自部署后端当前对外复现的协议契约。

## 范围

- 枚举前端当前依赖的 HTTP / WebSocket 契约
- 冻结必须逐字节一致的输出面
- 记录对前端可见的错误语义
- 明确列出当前不能靠”实现时猜测”解决的开放问题
- 覆盖前端现在依赖的文件策略与 multipart 文件传输叠加层

## 必须精确复现的输出面

| 输出面 | 当前 TS 位置 | 为什么必须一致 | fixture 覆盖 |
| --- | --- | --- | --- |
| Canonical JSON 排序 | `packages/shared/src/canonical.ts` | `intentHash` 跨运行时必须一致 | `canonicalJson` |
| `intentHash = SHA-256(canonicalJson)` | `packages/shared/src/canonical.ts` | WebAuthn / softkey proof 都绑定它 | `canonicalJson` |
| Cipher bundle AAD 字符串与 UTF-8 bytes | `packages/shared/src/protocol.ts` | 接收方解密完整性依赖相同 AAD | `aad` |
| `lock_key = SHA-256(“GL-lockkey” || uuid || lock_secret)` | `packages/frontend/src/crypto/protocol-utils.ts` | lock proof 校验依赖它 | `challengeDerivation.lock` |
| `lock_proof = SHA-256(“GL-lock” || uuid || challenge_id || challenge || lock_key)` | `packages/frontend/src/crypto/protocol-utils.ts` | TOFU 防抢锁核心 | `challengeDerivation.lock` |
| `expectedCompoundChallenge = SHA-256(“GLv2.5” || uuid || challenge_id || intent_hash || seed)` | `packages/frontend/src/crypto/protocol-utils.ts` | WebAuthn challenge 绑定操作意图 | `challengeDerivation.compound` |
| `deliveryProofChallenge = SHA-256(“GL-delivery-proof” || uuid || intent_hash)` | `packages/shared/src/senderAuth.ts` | detached delivery proof 校验依赖它 | `challengeDerivation.deliveryProof` |
| Multipart chunk IV/AAD 推导（`baseIv XOR chunkIndex`，AAD = `uuid || "chunk" || be32(index)`） | `packages/shared/src/multipart.ts` | 大文件解密完整性与防重排 | — |
| WebSocket 消息 schema | `packages/shared/src/ws.ts` | 实时同步兼容性 | `ws` |

冻结用的 JSON fixture 位于 `protocol-fixtures/selfhost-contract-v1.json`。

### 输入编码规则

所有 hash 推导遵循同一模式：每个输入独立编码为字节切片，按顺序拼接后送入 SHA-256。

| 参数类型 | 编码方式 | 示例 |
| --- | --- | --- |
| 域前缀字符串 | UTF-8 → bytes | `”GL-lockkey”`, `”GL-lock”`, `”GLv2.5”`, `”GL-delivery-proof”` |
| UUID | UTF-8 → bytes（字符串原样，不做解码） | 所有推导中的 `uuid` |
| Base64url 编码的输入 | **base64url decode → 原始字节** | `lock_secret`, `challenge_id`, `challenge`, `lock_key`, `seed` |
| Intent hash（hex 字符串） | **UTF-8 → bytes（64 字符 hex 字符串原样保留，不做 hex decode）** | compound challenge 和 delivery proof 中的 `intentHash` |

各函数的输出编码：

| 函数 | 输出编码 |
| --- | --- |
| `lock_key` | base64url |
| `lock_proof` | 小写 hex（64 字符） |
| `expectedCompoundChallenge` | base64url |
| `deliveryProofChallenge` | base64url |
| `intentHash` | 小写 hex（64 字符） |

### Canonical JSON 规则

`canonicalJsonStringify` 执行**递归**字母序 key 排序：

- 所有嵌套层级的 object key 均按字典序排列（JavaScript `Array.sort()` 默认行为）
- 数组元素顺序不变；只对数组内的 object key 排序
- `undefined` 值从输出中省略（整个 key 被丢弃）
- `null` 在 JSON 输出中保留为 `null`
- 排序后通过 `JSON.stringify` 序列化（标准 JSON 编码）

## HTTP 契约矩阵

| 路由 | 方法 | 请求 schema | 成功 schema | 当前前端调用点 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `/api/create_begin/:uuid` | `POST` | `CreateBeginRequestSchema` | `CreateBeginResponseSchema` | `apiClient.createBegin()` | 当前始终返回 `creationOptions`；password 模式兼容行为先冻结 |
| `/api/create_finish/:uuid` | `POST` | `CreateFinishRequestSchema` | `CreateFinishResponseSchema` | `apiClient.createFinish()` | 接受 `webauthn`、`password`、legacy `softkey` 这三种 schema 变体；但 `secure` channel 必须以 `webauthn` 完成，`quick` 才允许三者任选 |
| `/api/lock_begin/:uuid` | `POST` | `LockBeginRequestSchema` | `LockBeginResponseSchema` | `apiClient.lockBegin()` | 接收方上锁 begin；响应头可能设置用于 caller binding 的 commit-cookie 状态 |
| `/api/lock_commit/:uuid` | `POST` | `LockCommitRequestSchema` | `LockCommitResponseSchema` | `apiClient.lockCommit()` | 消费当前 lock challenge；响应头可能清理或轮转 commit-cookie 状态 |
| `/api/manage/compound_begin/:uuid` | `POST` | `CompoundBeginRequestSchema` | `CompoundBeginResponseSchema` | `apiClient.compoundBegin()` | 返回 admin mode、security profile、version，以及可选 receiver 身份；响应头可能设置用于 caller binding 的 commit-cookie 状态 |
| `/api/manage/compound_commit/:uuid` | `POST` | `CompoundCommitRequestSchema` 或 `SoftkeyCompoundCommitRequestSchema` | `CompoundCommitResponseSchema` | `apiClient.compoundCommit()` | update / deliver 主路径；响应头可能清理或轮转 commit-cookie 状态 |
| `/api/delete_commit/:uuid` | `POST` | 同 commit union，但 `intent.op = delete` | `{ ok: true }` | `apiClient.deleteCommit()` | compound commit 的 delete-only alias；继承相同的 commit-cookie caller-binding 语义 |
| `/api/public/:uuid` | `GET` | 无 | `PublicStatusResponseSchema` | `apiClient.publicStatus()` 与 polling fallback | 只返回活跃 channel 的公开状态；一旦 channel 已 tombstone 化或被 lazy purge，规范外部行为是 `404 NOT_FOUND`，而不是 `200` 终态快照 |
| `/api/decrypt_fetch/:uuid` | `GET` | 无 | `DecryptFetchResponseSchema` | `apiClient.decryptFetch()` | 交付后返回解密载荷；响应里会且只会出现 `cipherBundle` 或 `fileRef` 其中之一，`cipherVersion` 表示本次已交付密文的版本（当前 DO 实现里等于 `record.version - 1`），不是原始 channel record 的 `version` |
| `/api/file_policy` | `GET` | 无 | `FilePolicyResponseSchema` | `apiClient.filePolicy()` | 返回部署侧文件上限、legacy inline 兼容边界、chunk 参数和 multipart 能力；前端据此判断文件交付是否可用，并配置上传与分片参数 |
| `/api/file/initiate` | `POST` | `FileUploadInitiateRequestSchema` | `FileUploadInitiateResponseSchema` | `apiClient.fileUploadInitiate()` | 当 `S3_PUBLIC_ENDPOINT` 已设置时返回 S3 预签名 PUT URL；未设置时返回相对路径形式的 `file/chunk/<token>` 代理目标，并附带绑定当前上传会话的短时签名授权，Go API 代替浏览器流式转发 chunk 字节 |
| `/api/file/complete` | `POST` | `FileUploadCompleteRequestSchema` | `FileUploadCompleteResponseSchema` | `apiClient.fileUploadComplete()` | 校验已上传 chunk 的元数据，并返回后续写入 `compound_commit` 的 `fileRef` |
| `/api/file/fetch/:uuid` | `GET` | 无 | `FileFetchResponseSchema` | `apiClient.fileFetch()` | 对已交付的 multipart payload 返回每个 chunk 的下载 URL（`S3_PUBLIC_ENDPOINT` 已设置时为预签名 S3 URL，未设置时为相对路径形式、短时签名的 `file/download/<token>` 代理目标）；inline payload 仍只走 `decrypt_fetch` |
| `/api/ws/:uuid` | `GET` + WebSocket upgrade | 升级后走 `WsClientMessageSchema` | `WsServerMessageSchema` | `ChannelSync.connect()` | 当前未带 `Upgrade: websocket` 会返回 `426` + `{ ok: false, code: "BAD_REQUEST" }` |

当 `SELFHOST_API_S3_PUBLIC_ENDPOINT` 已设置（浏览器能直达外部 S3）时，chunk 字节直接走
`/api/file/initiate` 和 `/api/file/fetch/:uuid` 返回的 S3 预签名 URL。当未设置（如 Docker
内置 Garage）时，Go API 会签发短时有效的签名 proxy target，并通过
`/api/file/chunk/{token}`（PUT）和 `/api/file/download/{token}`（GET）代理路由替浏览器
流式转发 chunk 字节；前端拿到的是相对 `file/...` URL，因此不会破坏自定义 API base path。
其中 upload proxy target 会绑定当前 upload session；download proxy target 会绑定当前
channel/file version 与 chunk 元数据，因此删除或替换文件后，旧 token 会立刻失效，且不再依赖
进程内状态。

### Multipart 传输叠加层

- 所有新的 `payloadKind: "file"` 交付都走对象存储 `fileRef`；只有文本载荷走 inline `cipherBundle`。`/api/file_policy` 中的 `multipartThresholdBytes` 保留为 legacy 兼容/配置边界，不再在 inline 与 multipart 之间切换新的文件写入路径。
- update intent 必须在 `cipherBundle` 与 `fileRef` 之间二选一；multipart 交付还要求 `payloadKind: "file"`。
- `/api/decrypt_fetch/:uuid` 仍是交付元数据的权威来源，并且只会返回 `cipherBundle` 或 `fileRef` 二者之一。
- 只有当 `decrypt_fetch` 暴露出 multipart `fileRef` 时，`/api/file/fetch/:uuid` 才有意义。

## 错误语义矩阵

| Code | HTTP 状态 | 当前来源 | 含义 |
| --- | --- | --- | --- |
| `BAD_REQUEST` | `400` | Worker 边缘校验 | JSON 非法、schema 不匹配、UUID 非法、path/body UUID 不一致 |
| `BAD_REQUEST` | `426` | Worker WS upgrade gate | 命中 `/api/ws/:uuid` 但没有 WebSocket 升级头 |
| `METHOD_NOT_ALLOWED` | `405` | Worker router | HTTP 方法不对；会带 `Allow` 头 |
| `NOT_FOUND` | `404` | Worker router 或 DO | 路由不存在、channel 不存在、终态已 finalize，或 `/api/file/fetch/:uuid` 当前没有 multipart 文件载荷 |
| `BAD_REQUEST` | `400` | 文件协调路由 / S3 元数据校验 | 文件策略输入非法、multipart 元数据格式错误、chunk 缺失，或 S3 预签名/Stat 校验失败 |
| `STORAGE_ERROR` | `502` | self-host 文件代理路由 | 代理上传/下载无法访问当前配置的对象存储后端 |
| `NOT_IMPLEMENTED` | `501` | Worker router | 命中占位路由但未实现 |
| `INTERNAL_ERROR` | `500` | Worker 或 DO | 未预期异常或上游响应无效 |
| `RATE_LIMITED` | `429` | DO | 应用层限流；可能带 `Retry-After` |
| `CHANNEL_NOT_DELIVERED` | `409` | DO decrypt-fetch 读路径 | channel 存在，但当前还没有可供解密的密文 |
| `CHALLENGE_INVALID` | `401` | DO | challenge 缺失、过期或无效 |
| `CHALLENGE_CONSUMED` | `409` | DO | challenge 已被消费 |
| `LOCK_FORBIDDEN` | `403` | DO | 非法状态迁移、终态、或 lock 不允许 |
| `VERSION_MISMATCH` | `409` | DO | update/delete 版本过旧或乱序 |
| `NONCE_REPLAY` | `409` | DO | nonce 已消费 |
| `TIMESTAMP_OUT_OF_RANGE` | `400` | DO | 时间戳超出允许窗口 |
| `INTENT_HASH_MISMATCH` | `400` | DO | 声明的 `intentHash` 与实际 payload 不一致 |
| `CIPHER_BUNDLE_INVALID` | `400` | DO | cipher bundle 结构或完整性被拒绝 |
| `ASSERTION_INVALID` | `403` | DO | WebAuthn 或 softkey 签名校验失败 |
| `ATTESTATION_UNVERIFIABLE` | `403` | DO | create 阶段 attestation 校验失败 |

## Channel 状态机

后端必须精确执行以下状态迁移。未列出的迁移必须以 `LOCK_FORBIDDEN` 拒绝。

| 起始 | 目标 | 触发 | 说明 |
| --- | --- | --- | --- |
| `waiting` | `locked` | `lock_commit` | 需要有效的 `lock_proof` |
| `locked` | `delivered` | `compound_commit` | 首次交付；需 cipher bundle |
| `delivered` | `delivered` | `compound_commit` | 更新交付；version 必须递增 |
| `waiting`, `locked`, `delivered` | `deleted` | `delete_commit` | 需有效 sender auth（WebAuthn 或 softkey） |
| 任何非终态 | `expired` | TTL 到期 | 自动触发，无 API 入口 |

终态（`deleted`、`expired`）不允许任何后续迁移。一旦终态被 finalize 成 tombstone，或过期记录被 lazy purge，后续外部请求的规范行为就是返回 `NOT_FOUND`。`LOCK_FORBIDDEN` 仍用于活跃非终态记录上的非法迁移。

合法状态：`waiting`、`locked`、`delivered`、`deleted`、`expired`。

合法 admin mode：`webauthn`、`password`、`softkey`（`password` 的 legacy 别名；凡接受 `password` 的地方必须同时接受 `softkey`）。

合法 security profile：`quick`、`secure`。

Admin-mode 绑定不变量：`secure` channel 在 `create_finish` 必须使用 `webauthn`；`quick` channel 可以使用 `webauthn`、`password` 或 `softkey`。

## WebSocket 兼容要求

- 客户端消息必须通过 `WsClientMessageSchema`
- 服务端消息必须通过 `WsServerMessageSchema`
- 前端策略是”优先 WS，失败后 polling”
- 顺序要求是语义级别的：前端只接受 `version >= lastVersion`
- 服务端消息类型：`state_changed`、`channel_closed`（reason：`deleted` | `expired`）、`pong`
- 客户端消息类型：`subscribe`、`ping`

### Polling Fallback

当 WebSocket 断连时，前端回退到每 18 秒轮询 `/api/public/:uuid`（`POLL_INTERVAL_MS`）。这条路径与 WebSocket `state_changed` 是“兼容等价”，但不是逐字节一致：响应仍然使用 `PublicStatusResponseSchema`，而它本身不带 `version`，前端会在把 polling 结果转换成 `ChannelStateUpdate` 时复用本地 `lastVersion`。对于不存在、已删除、已过期的 channel，规范外部行为是 `404 NOT_FOUND`；前端仍兼容历史上的 `200` 终态快照，但 Go 后端应以 tombstone 驱动的 `404` 语义为目标。

## 当前明确保留的开放问题

1. commit-cookie 绑定目前是纯后端安全机制。前端不读取它，但自部署版在 M4 / M5 之前必须提供等价的 begin/commit caller 绑定能力。
2. `create_begin` 现在总是返回 `creationOptions`，即使 password 模式不以同样方式消费 WebAuthn。除非单独改前端契约，否则先保持现状。
3. rate-limit 的桶大小和窗口目前不属于 shared schema 契约。自部署版先复现 code/status 语义，再单独文档化策略。
4. 只有在 `/api/ws/:uuid` 语义和当前 polling fallback 都保持兼容的前提下，才能替换底层实时传输。

## Fixture 使用规则

- 新 fixture 统一追加到 `protocol-fixtures/selfhost-contract-v1.json`
- 不要把协议常量散落到多个测试文件里
- fixture 变更按契约变更处理：文档、JSON、测试必须一起更新

## v0.9.0 双协议契约（P0 / P1）

以下条款冻结后续实现的输入与输出。当前发布路径仍运行上面的 v0.8 契约。共享入口 [@zerolink/shared/pq1](../packages/shared/src/pq1.ts) 提供校验与字节构造，不启动新路由、迁移、官网倒计时或浏览器降级。

### 套件和请求边界

| 项目 | RSA | pq1 |
| --- | --- | --- |
| 不可变 `cryptoSuite` | `RSA-OAEP-256` | `MLKEM768-X25519` |
| 分享和管理路径 | `/s/:uuid#k=…[&af=…]` 和 `/m/:uuid[#wk=…]` | `/s/pq1/:uuid#k=…&af=…` 和 `/m/pq1/:uuid[#wk=…]` |
| POST 创建入口 | `/api/create_begin/:uuid` | `/api/pq1/create_begin/:uuid` |
| 接收方和载荷 | 原 JWK、SPKI 指纹、`encContentKey` | `receiverPubRaw`、域隔离指纹、每份载荷一组 `kemCiphertext` 和 `kdfSalt` |

- 仅在旧创建入口、已确定为 RSA 的通道、完整匹配旧结构且无新协议字段的历史记录或本地密钥上使用旧解析器。旧请求、响应、WS、AAD、指纹、签名及存储保持原样。缺少套件、空值、未知值、混合材料均不能触发通用 RSA 回退。先限流和限制请求大小，再用 `parseChannelJson` 检查原始 JSON，拒绝任意深度的重复键（含转义别名）、跨套件字段及 pq1 未知字段。解析后不得再推断被剔除的字段。
- pq1 路径公开套件。首次锁定要求唯一合法的 `k` 和 `af`，也可从同一已验证会话恢复。锁定后保留本地锚点。Quick 管理链接使用唯一的原格式 `wk`，Secure 使用 Passkey。核对创建响应的套件、UUID、完整同源路径且无查询参数和片段后才拼接片段。片段、密钥、口令和明文不得进入网络、日志或追踪。切换套件必须新建通道。
- 复用原表中的其余端点、错误封套、挑战、cookie、nonce 和版本规则。除策略、文件策略、心跳、关闭帧与错误外，pq1 通道 JSON 顶层必须有套件。GET 按服务端记录分派，客户端与路径和本地预期核对。POST 同时核对路径、请求、记录及意图的 UUID 和套件。错配在写入、消耗挑战前拒绝。旧后端返回 404 时停止。
- 创建 begin 明确传入 TTL，响应回显 UUID 和套件，核对后才生成凭证。finish 回显 UUID 和套件。空锁定密钥占位记录不算创建完成。锁定和管理 begin 传 UUID 与套件。锁定提交复算公钥指纹。管理 begin 仅在锁定后同时返回原始公钥和指纹。Quick 可用 password 或 WebAuthn，Secure 必须用 WebAuthn，`softkey` 别名仅保留给 RSA。
- pq1 的 public 和 WS `state_changed` 都带记录版本。waiting 不带指纹，locked 和 delivered 必须带指纹。subscribe 绑定 UUID 和套件。推送只刷新显示，乱序不能改变套件。文件 initiate 和 complete 都绑定 `channelUuid`、套件和上传会话，complete 明确传入 `chunkCount`。服务端保留对象归属、ETag、哈希、容量、顺序与下载授权校验。字段以 [严格结构定义](../packages/shared/src/pq1-schemas.ts) 为准。

### pq1 字节定义

`||` 表示字节串拼接。下表中的用途标签 `D(x)` 为 UTF-8 编码的 `ZeroLink/pq1/MLKEM768-X25519/`、ASCII 用途名和单个零字节。此处 D(x) 与下文的截止时间 D 无关。`H` 为 SHA-256，`J` 为递归按键名排序的紧凑 UTF-8 JSON，数组保序。协议键名、签名字符串均限定为 ASCII，存储键仅允许字母、数字与 `_./-`。整数使用 0 到 2^53−1 的十进制表示，不接受负号、小数或指数。时间戳用 UTC Unix 毫秒。UUID 为 21 个 NanoID 字符的原文。摘要、指纹、证明用小写十六进制，参与拼接时保留其 ASCII 表示。其余二进制采用无填充规范 Base64URL，尾部空闲位为零，参与拼接时先解码。JSON 内仍使用编码字符串。

| 结果 | 输入及计算 |
| --- | --- |
| 接收方指纹 | `hex(H(D(receiver) || raw-public[1216]))` |
| 锁定密钥 | `H(D(lock-key) || uuid || k[32])` |
| 锁定证明 | `hex(HMAC-SHA-256(lockKey, D(lock-proof) || J({uuid,lockChallengeId,lockChallenge,receiverPubFpr})))`，ID 为 16 字节，挑战为 32 字节 |
| 本地种子 AAD | `D(seed) || J({uuid,receiverPubFpr,format:"raw-seed-v1"})` |
| 材料摘要 | `materialHash = hex(H(D(material) || kemCiphertext[1120] || kdfSalt[32]))` |
| 上下文 C | `{uuid,version,receiverPubFpr,payloadKind,materialHash}`，version 为更新意图的提交前版本 |
| HKDF info 和文本 AAD | 分别为 `D(content-key) || J(C)`、`D(text) || J(C)`。文本 `aad` 必须等于重算结果的 Base64URL |
| 分片 AAD 和 IV | `D(chunk) || J({...C,index,chunkCount,chunkSizeBytes,totalPlaintextBytes})`，从 0 开始的 uint32 索引按大端补齐至 96 位，与随机 12 字节 base IV 异或 |
| 意图摘要 | `intentHash = hex(H(J(intent)))`，包含套件、UUID、操作、版本、时间戳与 24 字节 nonce |
| 更新挑战 | `H(D(update) || uuid || intentHash)`，用于独立投递证明 |
| 删除挑战 | `H(D(delete) || uuid || challengeId[16] || intentHash || seed[32])`，只需原管理认证 |

1. 接收方只用原生 WebCrypto 生成密钥。导出 32 字节 raw-seed 后，以原 Argon2id v19（65536 KiB、3 轮、并行度 1、独立 16 字节盐、32 字节输出）和 AES-256-GCM（随机 12 字节 IV、16 字节标签）加密。IndexedDB 保持 `zerolink-crypto` / `receiver-keys` / v1 / UUID。先以事务新增 pending，等提交和不可导出私钥回读验证成功再锁定，确认同一指纹后转为 confirmed。结果不明时保留，不覆盖、不批量迁移。
2. 每次更新为整份文本或整份文件做一次原生封装，使用不可导出 HKDF 基础密钥、全新 32 字节盐和 HKDF-SHA-256 派生不可导出 AES-256-GCM 密钥。保留原文本填充和文件封套，标签附在密文末尾。分片总数等于总明文长度除以分片大小向上取整，末片以外均为满片，每片增加 16 字节标签。重试复用相同密文或整份重新封装并换 IV。
3. 更新额外签署接收方指纹、必填 `payloadKind`、`expireAt`（整数或显式 null）及唯一完整 `cipherBundle` 或 `fileRef`。删除不带载荷。Quick 对挑战原始字节做 ES256 签名，传 64 字节 P1363 的小写十六进制。WebAuthn 按原规则绑定挑战、RP 和来源。提交成功才递增记录版本。解密按 `deliveryAuth.meta.version === cipherVersion` 重建原意图，先核对套件、公钥、固定的发送者 SPKI 指纹、签名、摘要和防回放状态。全部解密成功后才记录 `lastAcceptedDelivery = {version,deliveryHash:intentHash,acceptedAt}`，同版本不同摘要或版本回退均拒绝。仅 RSA 可在锚点和证明同时缺失时走旧流程。
4. 服务端持有锁定校验值，不能独立证明接收者身份。发送前从公钥复算指纹并带外核码。可信前端和原链接是前提。管理和发布签名仍为传统算法，不支持 KEM 的设备仍可查看状态、经原管理认证删除。浏览器能力、密钥丢失、认证失败分别处理，失败不清理非终态记录。

### 部署与截止时间

`GET /api/crypto_policy` 返回 `Cache-Control: no-store` 和 `{ok:true,createPolicy,serverTime,rsaSunsetAt}`。两个时间值为毫秒，未设置截止时为 null。前端只用于展示，服务端在创建 begin 和 finish 提交时分别检查。部署类型来自可信配置。配置时间使用 `YYYY-MM-DDTHH:mm:ss[.SSS]Z`。

- 官网的首次切换时刻 T0 来自固定发布记录 `activatedAt`。必须显式指定 `CRYPTO_CREATE_POLICY=pq-only` 和 `RSA_SUNSET_AT=D=T0+604800000 ms`。切换前沿用 RSA 创建，自 T0 起仅允许 pq1，跨 T0 的未完成 RSA 创建拒绝。重启、补丁与回退不能改变 T0 或延后 D。
- 自部署默认 `dual` 且无截止。可选 `rsa-only` 或 `pq-only`，只影响新建。显式截止仅允许搭配 `pq-only`，独立于官网。无效或矛盾配置阻止启动或发布。无法确认策略时暂停新建，存量访问继续执行最后有效策略。
- 每次访问、写入提交和授权前重查旧有效期。读取使用当前到期时间。投递时显式 null 恢复为 `createdAt + ttl`，整数则直接使用签署的时间。仅 RSA 应用 `min(原协议算出的有效期, D)`，不改签名中的 `expireAt`。达到有效期立即按终态处理，覆盖状态、管理、密文、实时连接和文件代理，过期或删除不复活。挑战和文件令牌不得越界，S3 直签无法及时失效或撤销时拒绝启用截止。关闭 WS 并异步幂等清理，不能撤回已下载字节。
- 错误沿用 `{ok:false,code}`。格式错误或混合字段为 400 `BAD_REQUEST`，禁止新建为 403 `CRYPTO_CREATE_FORBIDDEN`，合法但与通道冲突的套件为 409 `CRYPTO_SUITE_MISMATCH`，策略不可用为 503 `CRYPTO_POLICY_UNAVAILABLE`。终态优先返回 404 `NOT_FOUND`。认证沿用既有错误，不泄露底层解密原因。

### 验证与审查范围

[v0.8.0 合成样本](../protocol-fixtures/rsa-v0.8.0.json) 由标签 `9e3a4d1` 的加密函数生成，包含受保护的测试密钥、历史链接、签名文本和两片文件。原 v1 向量不变。[pq1 样本](../protocol-fixtures/pq1.json) 使用 [X-Wing 草案 11 附录 C](https://datatracker.ietf.org/doc/html/draft-connolly-cfrg-xwing-kem-11#appendix-C) 前两组公开材料。参数对照 [Chrome 指南](https://developer.chrome.com/docs/modern-web-guidance/guides/security/client-side-encryption) 和 [WebCrypto 草案](https://wicg.github.io/webcrypto-modern-algos/)。不兼容变更必须使用新标识。

- `pnpm test` 验证旧密钥回读、策略时间边界及损坏样本。`pnpm test:protocol` 需要独立测试数据库，Worker 测试与 Go 分别复算向量。这个阶段没有新生产路由或数据库迁移。
- 将 `PQ1_BROWSER_A` 和 `PQ1_BROWSER_B` 指向两个不同的可执行文件，运行 `pnpm --filter @zerolink/frontend test:e2e:pq1`。缺少原生能力或构建相同会失败。使用临时配置、真实 IndexedDB 和进程重启，不录制 trace。已测 Chrome 159.0.8154.108 与 Brave（Chromium 159.0.8154.59）双向，以 Chromium 145.0.7632.6 为负对照。将 `PQ1_BROWSER_LEGACY` 指向不支持该能力的 Chromium 可执行文件即可复现。省略时在内置 Chromium 中模拟密钥生成失败。
- 本阶段覆盖协议字节与设计边界。生产服务执行截止、真实存储升级、移动设备、跨版本原地回滚与独立安全复核仍需后续集成验收。
