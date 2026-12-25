# order-sync

从上游订单中心拉取新订单，写入本地库存服务。每 `poll_interval` 拉一次，单次请求超过 `request_timeout` 视为失败并按 `retry` 配置重试。

- 配置：`config/sync.yaml`
- 入口：`src/worker.js`
- 运维说明：`docs/ops.md`
