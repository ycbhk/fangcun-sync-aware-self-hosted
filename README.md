# Fangcun Sync Awareness - Self-hosted

This is the self-hosted relay for Fangcun Toolbox sync awareness. It only relays lightweight `sync-complete` events. It never receives SiYuan data, S3/WebDAV files, or S3/WebDAV credentials.

## Deploy with Docker

```bash
cp docker-compose.yml docker-compose.local.yml
# edit SYNC_AWARE_SECRET to a long random value
docker compose -f docker-compose.local.yml up -d --build
```

Use `https://your-domain.example.com` as the endpoint in Fangcun Toolbox. Put the same shared secret into every SiYuan device.

## Environment

- `PORT`: default `8787`
- `SYNC_AWARE_SECRET`: shared HMAC secret for all channels
- `CHANNEL_SECRET_<channelId>`: optional per-channel secret override
- `DATA_FILE`: optional JSON persistence file
- `RETENTION_MS`: event retention window, default 3 days

## API

- `POST /sync/v1/events`
- `GET /sync/v1/events?since=<cursor>&limit=50`
- `GET /sync/v1/health`
- `GET /sync/v1/ws`

All requests are HMAC-signed by the plugin.
