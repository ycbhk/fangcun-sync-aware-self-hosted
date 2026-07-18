# 方寸工具箱同步感知 - 自部署

这是方寸工具箱同步感知的自部署中继服务。它只转发轻量级 `sync-complete` 事件，不接收也不保存思源数据、S3/WebDAV 文件，或 S3/WebDAV 凭据。

## Docker 部署

```bash
# 复制一份本地配置，单独修改共享密钥
cp docker-compose.yml docker-compose.local.yml
# 将 SYNC_AWARE_SECRET 改成足够长的随机值
docker compose -f docker-compose.local.yml up -d --build
```

在方寸工具箱里把服务端地址填写成你的域名，例如 `https://your-domain.example.com`。所有思源设备都要填写同一个共享密钥。

## 环境变量

- `PORT`：服务监听端口，默认 `8787`
- `SYNC_AWARE_SECRET`：所有频道共用的 HMAC 共享密钥，用来校验请求签名
- `CHANNEL_SECRET_<channelId>`：可选的单频道密钥覆盖，用来给某个频道单独换密钥
- `DATA_FILE`：可选的 JSON 持久化文件路径，用来把事件落到磁盘
- `RETENTION_MS`：事件保留时长，默认 3 天

## 接口

- `POST /sync/v1/events`：上报一条同步完成事件
- `GET /sync/v1/events?since=<cursor>&limit=50`：拉取某个游标之后的新事件
- `GET /sync/v1/health`：健康检查接口
- `GET /sync/v1/ws`：WebSocket 实时通知接口

所有请求都由插件进行 HMAC 签名。

