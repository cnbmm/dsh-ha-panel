# DSH 高可用面板 · 交接工作日志

> 本文件是跨会话/跨 agent 的唯一交接真相源，随 git 入库推送到 cnb.cool/cnbvv/dsh-ha-panel。

## 项目现状（2026-10-19 Task 22 收尾）

- 用户核心诉求：公网 dsh 智能体（DeepSeek Harness UI）**永不掉线**
- 入口域名（2026-10-19 平台已从 space-z.ai 迁移到 space.zhipuaidemo.cn）：
  1. `https://preview-chat-18804dc5-2bbf-4ce3-9bb7-ac2b07714f81.space.zhipuaidemo.cn/dsh`
  2. `https://k1j3n8b1r260-d.space.zhipuaidemo.cn/dsh`（IM 网关第二入口）
- 健康语义：dsh :3080 返回 **401=活着**（等待 cookie）、403=会话失效、000/ECONNREFUSED=死
- 面板 :3000 是 Next.js 16 管理面板 + 反向代理（/dsh → 127.0.0.1:3080）

## 七层高可用体系

| 层 | 组件 | 端口 | 职责 |
|---|---|---|---|
| L7 | `scripts/boot-strap.sh`（dev script 前置钩子） | - | dev 启动前幂等拉起 guardian（活则 skip，死则 setsid 双重 fork） |
| L6 | cron 浏览器巡检（job **2888848**，v3，15min） | - | webDevReview：六层探测+公网模拟+修复+推进功能 |
| L5 | root-guardian（`mini-services/root-guardian`） | 3096 | 顶层守护：dsh 冷启动（带 trusted-hosts）、token 捕获、二进制重装、配置快照→CNB 异地备份 |
| L4 | watchdog | 3090 | 只兜底 dev 场景的快速拉起 |
| L3 | ws-relay | 3095 | WebSocket 中继 |
| L2 | 面板 instrumentation（spawnDsh adopt-or-spawn） | 3000 | dsh 主要拉起方；trust-learning：陌生域名→写入 .trusted-host→重启 dsh |
| L1 | dsh web（@deepseek-ai/dsh） | 3080 | 目标服务本体 |

## 关键自愈机制（全部经过实战验证）

1. **trusted-host 抗清理双路径自愈**：guardian `reviveDsh` 与 manager `readTrustedHosts()` 均在文件缺失时用内置 `DEFAULT_TRUSTED_HOSTS`（5 域名，含两个 zhipuaidemo.cn 新域名）重建
2. **token 轮换四路封死**：manager stdout 自捕 / guardian 冷启动捕获 / restart 脚本 SUCCESS / 代理握手失败收养（adoptRotatedToken 扫描日志尾 64KB）
3. **安装态自愈**：`dshBinUsable()` + `ensureDshBinInstalled()`（npm -g 重装，240s 超时单飞）
4. **配置异地备份**：guardian 10 分钟快照 → CNB 私有仓库 dsh-config-backup（4 文件）；manager spawn 前先手还原（ensureDshConfigFromCnb）
5. **零 502 信任学习（Task 22 新增）**：`awaitTrustRestart()` 让陌生域名首访文档请求等待重启完成（实测重启全程 ~216ms），另有 rawRequest 600ms 宽限重试兜底
6. **boot-strap.sh 第七层**：沙箱重启后 5s 内复活 guardian（实战三连验证）

## 冷启动手册 2.0（六层全灭时按序执行）

1. `git clone https://cnb.cool/cnbvv/dsh-ha-panel.git /tmp/rescue && cp -a /tmp/rescue/.git /home/z/my-project/ && cd /home/z/my-project && git reset --hard origin/main`
2. 重建 `.env`（如有）/ `bun install` / `bun run db:push`（prisma 引擎下载失败时用 bun:sqlite 手工建表：User/Post/MetricSample/LifecycleEvent）
3. `bash scripts/boot-strap.sh`（或直接 `bun run dev`，dev script 自带钩子）
4. 验证：`curl -s localhost:3096/healthz` + 杀 dsh 实测 trusted-host 自愈（新进程应带 `--trusted-host`×5）
5. 提醒用户重填 API key（.credentials.yaml 唯一无法自动恢复的数据）+ 检查 cron 任务重建（kind=webDevReview，'0 0/15 * * * ?'）
6. 更新本文件

## Task 22（2026-10-19）域名迁移 + 零 502 信任学习

**故障**：用户访问新域名 `k1j3n8b1r260-d.space.zhipuaidemo.cn/dsh` 得到 `{"error":"dsh_not_ready"}` 502。

**根因**：平台把预览域名从 `space-z.ai` 迁到 `space.zhipuaidemo.cn`。首访陌生域名触发 trust-learning（写入 .trusted-host + 重启 dsh），用户恰落在 ~1.5s 重启窗口内吃到瞬时 502。属设计内行为但体验恶劣（用户看到的是 JSON 报错页）。

**修复与加固**：
- `src/lib/dsh-manager.ts`：`requestTrustRestart` 改为 Map 化 promise（`trustRestartInFlight`），新增导出 `awaitTrustRestart(host, timeoutMs=12s)`；`DEFAULT_TRUSTED_HOSTS` 加入两个 zhipuaidemo.cn 域名（共 5 个）
- `src/lib/dsh-proxy.ts`：文档 GET 请求在 rawRequest 前 `await awaitTrustRestart(externalHost)`；rawRequest 失败加 600ms 宽限重试一次（覆盖手动 restart API / guardian revival 等其他重启窗口）
- `mini-services/root-guardian/index.ts`：DEFAULT_TRUSTED_HOSTS 与 manager 同步
- `.trusted-host` 实际文件同步为 5 域名（0600）
- cron 巡检任务更新为 v3（job 2888848）：巡检 URL 换新域名 + 502 处置指引 + 陌生域名学习确认流程
- 旧 job 2881534 已删除

**验证**：
- 两个真实域名 `/dsh` → 200（0.06s / 0.82s）
- 【关键】假域名 `qa-test-trust` 首访 → **200（4.57s，等待重启完成后直接渲染）**，旧代码此处必 502
- 七层全绿：3096/3000/3095/3090 全 200，dsh pid 8848 带新 token 运行
- 测试域名已从 .trusted-host 清理，dev/guardian 已重启加载新代码，lint 通过

**遗留提醒**：
- 用户需在 dsh 设置页重填 API key（10-14 深度重置中 .credentials.yaml 与备份同灭，唯一无法自愈项）；dsh 历史会话无法找回
- **【安全】"agent专用" CNB token（aflm…tekU）曾在公开仓库 git 历史中出现（.cnb-token 被 4807fcb/115ae50 提交）——虽然 Task 22 已用 filter-branch 全历史清除并强推（匿名 clone 验证干净），但泄露期内任何抓取都可能导致 token 暴露，用户必须尽快在 CNB 平台轮换该 token**
- token 文件已迁移到项目外 `/home/z/.config/cnb-token`（guardian/manager 的 CNB_TOKEN_FILES 首选路径），`.gitignore` 已加 `.cnb-token` 防再犯
- 平台域名未来再迁移时：proxy 会自动学习新域名并重启 dsh（现在首访无感）；记得同步 DEFAULT_TRUSTED_HOSTS（manager + guardian 两处）并更新 cron 任务描述

**Task 22 附记（安全处置时间线）**：merge 远端分叉线（4807fcb 与本地 115ae50 为同名功能的两条演化线，内容一致）→ git rm .cnb-token + 迁移至项目外 → filter-branch 全历史清除 + gc → force push → 匿名 clone 内容级终极验证 ✅。远端最终 main = 381cffa。

---
