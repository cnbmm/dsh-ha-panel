# dsh-ha-panel — DeepSeek Harness 高可用管理面板

一个为 [dsh（DeepSeek Harness）](https://www.npmjs.com/package/@deepseek-ai/dsh) 打造的 **永不掉线** 高可用守护体系：Next.js 16 管理面板 + 七层自愈架构，覆盖进程、令牌、安装态、配置、公网巡检的全链路自愈。

> 设计目标：只要宿主环境仍在运行，dsh 智能体就不应因任何单点故障而对用户不可用——包括沙箱/容器整体重启。

## 架构总览

```
用户浏览器
   │  https://<your-domain>/dsh
   ▼
Caddy 网关 (:81/:443)                    ← Caddyfile：反代 + XTransformPort 分流
   │
   ▼
Next.js 面板 (:3000)                     ← /dsh shim 反代 + 注入 __DSH_TRANSPORT__
   │  src/app/dsh/[[...path]]/route.ts      src/lib/dsh-proxy.ts（token 收养 / 会话握手）
   ▼
dsh web (:3080)                          ← @deepseek-ai/dsh，dsh-manager 拉起与令牌管理

守护链（互相监督，任何一层倒下都被上层自动扶起）：
  L7  boot bootstrap        scripts/boot-strap.sh（dev script 前置钩子，沙箱重启后 5s 复活 guardian）
  L6  cron 浏览器巡检        平台侧定时任务：agent-browser 走公网域名做端到端 QA
  L5  root-guardian (:3096) mini-services/root-guardian：20s 探针 + preflight + 安装态自愈 + 配置备份还原
  L4  panel-watchdog (:3090) mini-services/panel-watchdog：进程级拉起 dsh / dev
  L3  ws-relay (:3095)      mini-services/ws-relay：WebSocket 中继健康自检
  L2  Next.js 面板 (:3000)  /api/dsh/status 聚合健康视图 + instrumentation 托管 guardian
  L1  dsh (:3080)           业务本体
```

## 核心自愈机制

| 机制 | 位置 | 说明 |
|---|---|---|
| **令牌四路同步** | `src/lib/dsh-manager.ts` | manager stdout 自捕 / guardian 冷启动自捕 / 重启脚本 SUCCESS 同步 / 代理握手失败时 `adoptRotatedToken()` 从日志尾部扫描收养新 token，回写内存 + `~/.dsh/.web-token`(0600) |
| **401/403 语义化重试** | `src/lib/dsh-proxy.ts` | 401=进程活着、403=会话失效——代理对两者都触发 re-handshake，先收养轮换令牌再重试 |
| **安装态自愈** | `mini-services/root-guardian/index.ts` | `dshBinUsable()`（statSync 跟随 symlink 识别坏链）+ `ensureDshBinInstalled()`（npm -g 重装，240s 超时，单飞去重） |
| **配置备份还原** | guardian 每 10 分钟快照 | `.credentials.yaml` / `.trusted-host` / `.web-token` / `cordis.patch.yml` → `dsh-backup/`；冷启动前 `restoreDshConfigIfWiped()` 自动还原 |
| **preflight 开机预检** | guardian | 启动时立即探四服务并拉起，不等探针周期，冷启动 MTTR < 1min |
| **委托超时兜底** | guardian | watchdog 连续 4 次（~80s）拉不起 dsh 时 guardian 直接介入 |
| **boot bootstrap** | `scripts/boot-strap.sh` | 沙箱/容器重启后平台只会跑 dev script——把 guardian 冷启动挂进 `bun run dev`，幂等（3096 活着即跳过）、不阻塞 dev |

## 快速开始

### 环境要求

- [bun](https://bun.sh) ≥ 1.x（包管理 + 运行时）
- Node.js ≥ 20（dsh 以 npm 全局包运行）
- Caddy（可选，公网网关）
- 一个能访问 LLM API 的 key（在 dsh 设置页填入）

### 安装与启动

```bash
# 1. 安装依赖
bun install

# 2. 初始化数据库（SQLite）
bun run db:push

# 3. 安装 dsh（npm 全局）
npm install -g @deepseek-ai/dsh

# 4. 启动面板（dev script 已内置 boot-strap 钩子，会顺带拉起 guardian）
bun run dev

# 5. 手动拉起守护层（通常 guardian 会自动做；调试时可手动）
(cd mini-services/root-guardian && nohup bun index.ts >> guardian-stdout.log 2>&1 &)
(cd mini-services/panel-watchdog && nohup bun index.ts >> ../panel-watchdog.log 2>&1 &)
(cd mini-services/ws-relay && nohup bun index.ts >> ../ws-relay.log 2>&1 &)

# 6. 验证
curl -s http://127.0.0.1:3096/healthz   # guardian
curl -s http://127.0.0.1:3000/api/dsh/status
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3080/   # 401 = dsh 活着
```

打开 `http://localhost:3000` 进入管理面板，`http://localhost:3000/dsh` 进入 dsh（面板会自动反代并注入传输层标记）。

### 健康语义速查

| 探测点 | 正常值 | 含义 |
|---|---|---|
| `:3080/` | **401** | dsh 活着（未带令牌被拒，属正常） |
| `:3080/` 带 cookie 得 403 | 会话失效 | 代理会自动 re-handshake |
| `:3096/healthz` | 200 | guardian 守护中 |
| `:3000/api/dsh/status` | 200 | 面板聚合视图（installed/running/tokenAvailable） |

## 目录结构

```
├── scripts/boot-strap.sh        # L7 沙箱重启 bootstrap（幂等拉起 guardian）
├── Caddyfile                    # 网关：/dsh → :3000，XTransformPort → 内部端口
├── prisma/schema.prisma         # SQLite（巡检事件/配置草稿/指标）
├── mini-services/
│   ├── root-guardian/           # L5 全栈守护（探针/preflight/安装态/备份还原）
│   ├── panel-watchdog/          # L4 进程级看门狗
│   └── ws-relay/                # L3 WebSocket 中继
├── src/
│   ├── app/dsh/[[...path]]/     # dsh 反代 shim（注入 __DSH_TRANSPORT__）
│   ├── app/api/dsh/*            # 状态/重启/升级/事件/日志/备份/体检等 API
│   ├── components/panel/        # 事件时间线/日志查看/配置编辑/备份管理/系统监控
│   ├── lib/
│   │   ├── dsh-manager.ts       # dsh 生命周期 + 令牌管理 + adoptRotatedToken
│   │   ├── dsh-proxy.ts         # 反代握手/会话/401-403 自愈
│   │   ├── dsh-watchdog.ts      # watchdog 管理器
│   │   └── root-guardian-manager.ts
│   └── instrumentation.ts       # Next 启动钩子：adopt-or-spawn guardian
├── examples/websocket/          # socket.io 前后端最小示例
└── tests/                       # 构建脚本
```

## 移植适配指南

本项目诞生于受限沙箱环境，以下路径/约定按你的环境调整（全局搜索替换即可）：

| 代码内路径 | 说明 | 建议改法 |
|---|---|---|
| `/home/z/my-project` | 项目根 | 你的仓库检出路径 |
| `/home/z/.dsh` | dsh 配置目录（DSH_HOME） | `src/lib/dsh-manager.ts` 顶部常量 |
| `/home/z/dsh-data` | dsh 数据/日志目录（DSH_DATA_DIR） | 同上 |
| `/home/z/.npm-global/bin/dsh` | dsh 可执行文件 | guardian 的 `dshBinUsable()` |
| `:3090/:3095/:3096` | 守护层端口 | 各 mini-service 与 manager 常量 |
| `--trusted-host` | dsh 信任域名列表 | 面板"设置"页可动态增改，存于 `.trusted-host` |

> 环境差异提示：若你的宿主没有"重启即清空进程"的问题，L7 boot bootstrap 可不挂；但保留它完全无害（幂等）。

## 面板功能

- **系统监控**：dev/dsh/watchdog/relay/guardian 五层实时健康 + 内存/负载
- **事件时间线**：guardian 生命周期事件（revive/install/token-adopted/restore…）
- **日志查看**：dsh/guardian/watchdog/relay 日志聚合 + 追踪
- **配置编辑**：dsh 声明式配置（cordis.patch.yml）+ Provider 管理
- **备份管理**：配置快照一键查看/还原
- **升级卡**：dsh 版本检测与升级（注意：当前实现非原子，升级失败请用重装兜底）
- **Provider 体检**：各 LLM Provider 连通性与延迟

## FAQ

**Q: 为什么 `:3080` 返回 401 还说服务正常？**
A: 401 说明 HTTP 服务在响应、只是没带会话令牌——这是"活着"的最低成本探针。403 才代表会话失效。

**Q: token 被轮换后面板全 403？**
A: 正常情况下 `adoptRotatedToken()` 会自动收养。极端情况可在面板重启 dsh（走 manager，避免任何绕过 manager 的重启方式——那正是历史上 403 事故的根源）。

**Q: 沙箱/容器重启后所有服务都没了？**
A: 这正是 L7 存在的原因。只要 `bun run dev` 是你的启动入口，guardian 会随之复活并拉起一切。

**Q: koffi 原生模块构建失败？**
A: dsh 的部分子功能（非 web 核心）依赖 koffi，构建不出不影响面板与 dsh web 模式运行。

## License

MIT
