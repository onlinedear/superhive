# RA2A 连接器：构建与部署 Runbook

适用：rooter.park.mcd.ai（10.126.29.120），SuperHive 0.9.7 + ra2a-connector 0.1.0。
前置：本机能构建仓库；能 SSH 到服务器（10022，root，密钥）。

## 1. 本机构建

    cd ~/Projects/superhive-gitlab
    git checkout feat/ra2a-connector
    pnpm install --ignore-scripts          # 若离线缺 xlsx，先按下面“xlsx 兜底”
    pnpm --filter @superhive/protocol build
    pnpm --filter @superhive/web build
    pnpm --filter superhive build          # 产出 dist/cli.js、dist/server/index.js、web/、skills/

xlsx 兜底（离线环境常见）：
    cp pnpm-lock.yaml /tmp/lock.bak && cp apps/web/package.json /tmp/web.bak
    sed -i 's#https://cdn.sheetjs.com/xlsx-0.20.3/xlsx-0.20.3.tgz#file:/tmp/sh-dl/xlsx-0.20.3.tgz#g' pnpm-lock.yaml apps/web/package.json
    pnpm install --offline --ignore-scripts
    cp /tmp/lock.bak pnpm-lock.yaml && cp /tmp/web.bak apps/web/package.json

## 2. 部署（覆盖全局包，先备份 dist）

    ssh -p 10022 root@10.126.29.120 'cd /usr/lib/node_modules/superhive && cp -a dist dist.bak.$(date +%s)'
    rsync -a -e 'ssh -p 10022 -i ~/.ssh/id_ed25519' packages/superhive/dist/ root@10.126.29.120:/usr/lib/node_modules/superhive/dist/
    rsync -a -e 'ssh -p 10022 -i ~/.ssh/id_ed25519' packages/superhive/web/ root@10.126.29.120:/usr/lib/node_modules/superhive/web/
    rsync -a -e 'ssh -p 10022 -i ~/.ssh/id_ed25519' packages/superhive/skills/ root@10.126.29.120:/usr/lib/node_modules/superhive/skills/
    rsync -a -e 'ssh -p 10022 -i ~/.ssh/id_ed25519' packages/superhive/package.json root@10.126.29.120:/usr/lib/node_modules/superhive/package.json

关键一步：rsync 会保留 644 权限，而 /usr/bin/hive 指向 dist/cli.js，必须可执行：

    ssh -p 10022 root@10.126.29.120 'chmod +x /usr/lib/node_modules/superhive/dist/cli.js'

## 2.5 状态目录持久化（重要，勿回退）

connector 的 outbox/任务/样本落在 `/var/lib/ra2a-connector/<peer>/ra2a.sqlite`（不是 /tmp）。systemd service 必须带 `StateDirectory=ra2a-connector`（systemd 自动建目录并授权给 superhive），否则重启后排队消息会丢：

    [Service]
    StateDirectory=ra2a-connector

代码侧支持 `--state-dir` 覆盖（默认 `/var/lib/ra2a-connector/<peer>`）。旧版用 `mkdtemp(/tmp)`，升级后旧 /tmp 残留可删：`rm -rf /tmp/ra2a-connector-*`。

## 3. 重启

    ssh -p 10022 root@10.126.29.120 'systemctl reset-failed superhive; systemctl restart superhive; sleep 4; systemctl restart ra2a-connector@chloe; sleep 6; systemctl is-active superhive ra2a-connector@chloe'

## 4. 验证

健康与状态：

    curl -s https://rooter.park.mcd.ai/health
    curl -s https://rooter.park.mcd.ai/ra2a-connector/status

期望 status.peers[0] 里同时有：
- state: online
- lastHeartbeatAt: 30 秒内的时间
- heartbeatSupported: true
- protoP95Ms: 小于 100（首次发消息后才有样本）

发一条真实任务（任选网页或 WS）：

    # 网页：在房间发 “@chloe 心跳测试：回个 pong”
    # 期望：interim「已转交给 chloe（任务 ra-xxxx）」→ final「pong」

任务时间线：

    curl -s 'https://rooter.park.mcd.ai/ra2a-connector/peers/chloe/tasks?limit=1'

期望字段：sentAt / acceptedAt / resultAt；dispatchedAt 与 processingAt 可能为 null（协议 0.1.0 没有 notify 回调）；attempts 为自动重试次数。

本次实测（2026-12-16 15:58）：
- health: 0.9.7，active
- heartbeat: supported=true，lastHeartbeatAt 正常刷新
- 任务「pong」：e2e p95 5338ms（含模型），protocol protoP95 35ms（旧版 276ms）
- tasks: acceptedAt 与 resultAt 均有值；traceId 由连接器生成（tr-uuid）并写回 outbox envelope，三处一致

## 4.1 与真实对端做端到端 trace 验证（chloe）

1) 对端（.156）在 /opt/ra2a-chloe/config.json 的 peers 里加：

     hive-chloe: { url: https://rooter.park.mcd.ai/ra2a-connector/ra2a/v1, token: <共享 token> }

   重启 ra2a-chloe。

2) 本端（.120）/etc/ra2a-connector/chloe.env 设 PEER_URL=https://steven.park.mcd.ai/ra2a/v1，
   /etc/ra2a-connector/chloe.token 写同一个共享 token；重启 ra2a-connector@chloe。

3) nginx 必须允许 POST 进入 ingress（否则结果回写 403）：

     location /ra2a-connector/ra2a/v1/ {
       proxy_pass http://127.0.0.1:8090/ra2a/v1/;
       proxy_http_version 1.1;
       proxy_set_header Host $host;
     }

4) 发一条带标记的消息，验证三处 traceId 一致：

     ssh root@10.126.29.156 'sqlite3 /opt/ra2a-chloe/chloe.sqlite "select json_extract(payload,'$.traceId'), substr(json_extract(payload,'$.text'),1,20) from ra2a_inbox order by rowid desc limit 1"'
     curl -s 'https://rooter.park.mcd.ai/ra2a-connector/peers/chloe/tasks?limit=1'
     ssh root@10.126.29.120 'sqlite3 /var/lib/superhive/.superhive/hive.sqlite "select meta from messages order by seq desc limit 1"'

本次实测 traceId = tr-2ff46c31-2134-4e66-8b39-a2ddc6dd20e2，三处一致；protoP95 37ms。

## 4.2 切换链路：本机 stub ↔ 真 chloe

连接器认的是这两个文件：
- /etc/ra2a-connector/chloe.env 里的 PEER_URL
- /etc/ra2a-connector/chloe.token（对端共享 token）

### 切到本机 stub（不依赖外网/对端）

stub 是全局包里的演示 ingress（chloe-ingress.mjs），监听 127.0.0.1:8091，没有 systemd 单元，当前是手动进程。

    ss -ltn | grep 8091 || (cd /usr/lib/node_modules/superhive && nohup node chloe-ingress.mjs >/tmp/chloe-stub.log 2>&1 &)
    sed -i 's#^PEER_URL=.*#PEER_URL=http://127.0.0.1:8091/ra2a/v1#' /etc/ra2a-connector/chloe.env
    cp /etc/ra2a-connector/stub.token /etc/ra2a-connector/chloe.token
    chmod 600 /etc/ra2a-connector/chloe.token
    systemctl restart ra2a-connector@chloe

验证：发 @chloe，应在几秒内收到 stub 的固定回复；/status 的 protoP95 正常。

### 切到真 chloe

    sed -i 's#^PEER_URL=.*#PEER_URL=https://steven.park.mcd.ai/ra2a/v1#' /etc/ra2a-connector/chloe.env
    printf %s <共享 token> > /etc/ra2a-connector/chloe.token && chmod 600 /etc/ra2a-connector/chloe.token
    systemctl restart ra2a-connector@chloe

前提（缺一不可）：
1. chloe 的 config.json 里有 hive-chloe 条目，token 与上面一致；
2. chloe 那边能访问我们的 ingress（nginx 允许 POST /ra2a-connector/ra2a/v1/，否则结果回写 403）；
3. chloe 进程在跑（systemctl is-active ra2a-chloe）。

切换后不必改 Hive 侧任何配置；房间成员还是 chloe，只是它背后的实现变了。

## 5. 回滚

    ssh -p 10022 root@10.126.29.120 'cd /usr/lib/node_modules/superhive && rm -rf dist && mv dist.bak.<时间戳> dist && systemctl restart superhive && systemctl restart ra2a-connector@chloe'

（dist.bak.* 每次部署前自动生成，按时间戳选最近一个。）

## 6. 排障

| 症状 | 原因 | 处理 |
| --- | --- | --- |
| superhive 203/EXEC | dist/cli.js 丢了执行位 | chmod +x dist/cli.js |
| 连接器 401 | peer token 不一致 | 改 /etc/ra2a-connector/<peer>.token 后重启连接器 |
| protoP95 高 | 旧版没 flush | 确认部署的是含 outboundPass 的版本 |
| heartbeatSupported=false | 对端没有 well-known | 正常降级：用接触时间判活 |
| 页面还是旧 UI | web 没同步 | 确认 rsync 了 packages/superhive/web/ |

