# 项目指令：free-llm-router（现行纪律）

> 多供应商账号池 → 一个 OpenAI / Anthropic 兼容入口，部署在 Cloudflare Workers。
> 完整历史（设计论证、实测、踩坑）见 `docs/agents-history.md`，本文件只留现行纪律。
> 易变数字（测试数、行数、供应商数）一律以命令输出为准，不写死：
> `npm test`、`npm run typecheck`、`ls src/providers`。

## 语言约束

- 正文、代码注释、文档、提交信息使用中文；标识符与配置键英文。

## 架构要点

- Worker 只做路由/鉴权/上游 fetch/Cron 扇出；状态只在 DO（AccountPool / TaskRunner / ChatStore）。
- 凭据只存密文（AES-GCM，未配 `CREDENTIAL_KEY` fail-closed）；续期只走 `refreshAndPersist`。
- 带凭据出站只走 `credentialFetch`（HTTPS + 重定向白名单）；超时信号用 `boundedSignal`，
  拿到响应头后必须 `stop()`，流式靠空闲超时兜底。
- 子密钥配额走 DO 同步 SQL 预留/结算；工具执行有预算与并发租约，不新增无界路径。
- 换号/罚号只消费单一决策表；流终态 exactly-once 结算（含配额）。
- 协议层不静默丢弃改变语义的字段：映射或明确报错。

## 安全红线

- 不把 token/secret/state 原值写进日志、错误响应或测试 fixture。
- 管理面只认主密钥；子密钥不得触 `/admin/*`；回调 state 是能力凭证，单次消费。
- 新增出站请求默认拒绝私网/非标准端口/userinfo；新增供应商须过契约测试并登记能力。
- 部署、推送、打 tag 需用户明确授权；备份快照含凭据密文，文件须加密保管（见 DEPLOY.md）。

## 工程纪律

- 改行为先补/改行为测试；字符串断言只留结构不变量。
- `npm run typecheck` 含 tests 双配置；不许 `any`/`@ts-ignore` 糊弄类型错误。
- CI：audit、test、coverage 报告、typecheck、前端语法、bundle 预算门禁。
- DO 迁移只追加新 tag，不改已应用 tag；回滚与不可回滚清单见 DEPLOY.md。
- 发现本文与实测不符，先改本文再改代码；历史细节查 `docs/agents-history.md`。
