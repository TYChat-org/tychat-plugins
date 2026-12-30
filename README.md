# tychat-plugins

TYChat 官方插件：文件传输（客户端插件 `TYChatFileTransfer` + 服务端插件 `FileTransferServerTool`）。

## 目录

```
file-transfer/
├── client/   TYChatFileTransfer —— XPR 客户端插件
│   ├── plugin.json         清单（permissions: FileTransfer, ChatRead；commands file / menus「文件」/ messageActions save-file）
│   ├── main.cjs            stdio JSON-RPC 协议循环 + 事件处理
│   ├── lib/transfer.cjs    Node HTTP 上传 / Range 断点续传下载（纯 Node，可单测）
│   ├── test.cjs            自测（mock 文件服务 + main.cjs 协议驱动）
│   └── README.md
└── server/   FileTransferServerTool —— XPR-Server 服务端插件
    ├── server-plugin.json  清单（permissions: NetListen, StorageRead, StorageWrite；能力 FileTransfer）
    ├── main.mjs            激活入口（host.provide('FileTransfer', provider)）
    └── file-service.mjs    HTTP 文件服务（POST /api/files、GET /api/files/:id + Range 续传）
```

## 安装

- **服务端**：把 `file-transfer/server/` 复制为 `<Hub 数据目录>/ServerExPlugin/FileTransferServerTool/`，
  重启 Hub 后在控制台执行 `trust FileTransferServerTool`（默认不信任插件），再重启。
- **客户端**：把 `file-transfer/client/` 复制为 `<TYChat 安装目录>/ExPlugin/TYChatFileTransfer/`，
  在 TYChat 的插件管理中启用并信任 `FileTransfer` 权限（该权限允许拿到本次连接的文件 token，即读写服务端全部文件）。

## 测试

```bash
node --test file-transfer/client/test.cjs      # 8 项：上传 / 401 / 下载 / 206 续传 / 416 清残片 / 握手 / 协议驱动 / 右键保存
```

服务端插件与 Hub 内核的集成测试（`files` / `e2e-file` / `kernel-plugin`）位于伞仓 `tychat` 的
`integration/test/`（需要 `hub/` 与 `plugins/` 两个 submodule 同时在位）。

## 打包成 .xprplugin

用 `tychat-plugin-sdk` 仓的 `xprpack.cjs`：

```bash
node <path-to-tychat-plugin-sdk>/xprpack.cjs file-transfer/client -o dist/TYChatFileTransfer.xprplugin
node <path-to-tychat-plugin-sdk>/xprpack.cjs file-transfer/server -o dist/FileTransferServerTool.xprplugin
```

（`file-transfer/server/` 里只有 `server-plugin.json` → 服务端包，`flags` bit0=1；默认加密打包。）

## 契约

- 文件传输契约：<https://github.com/TYChat-org/tychat-protocol/blob/main/docs/file-transfer-contract.md>（`tychat-protocol` 仓）
- 客户端插件 SDK：<https://github.com/TYChat-org/tychat-plugin-sdk>
- 伞仓（集成与发布）：<https://github.com/TYChat-org/tychat>

## License

GPL-3.0-or-later，详见 [LICENSE](LICENSE)。
