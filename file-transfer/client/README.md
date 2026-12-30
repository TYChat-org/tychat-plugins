# TYChatFileTransfer（XPR 客户端文件传输插件）

配合服务端 `FileTransferServerTool` 插件使用，契约见 [tychat-protocol/docs/file-transfer-contract.md](https://github.com/TYChat-org/tychat-protocol/blob/main/docs/file-transfer-contract.md)。

## 做什么

主程序（2026-12-30 起）**不含任何文件传输实现**（无内置 FileClient、无内置附件按钮、无双击下载、无 HostFileUpload/HostFileDownload 代理）；上传/下载全部在本插件：

- 上传：输入框工具条的「文件」按钮（`ChatComposerToolbar` 槽位）或 `/file` 命令（也支持收到文本 `!file`）→ `HostFilePickOpen` 弹宿主文件框 → Node 自实现 `POST /api/files` 上传 → `HostFileSendAsMessage` 发送文件消息。
- 下载：文件消息右键菜单「保存文件到…」（`contributes.messageActions`，id `save-file`）→ `HostFilePickSave` → Node 自实现 `GET /api/files/:id` 到所选路径；或收到 `kind:file` 的入站消息时自动下载到插件目录 `downloads/`。两者都走 `.part` + `Range` 断点续传（206 追加 / 200 重下 / 416 清残片）。
- 宿主只提供：会话参数（`HostFileService`）、文件对话框（`HostFilePickOpen/Save`）、发送文件消息（`HostFileSendAsMessage`）。**HTTP/Range 传输全在 Node 插件里**。

## 目录

```
TYChatFileTransfer/
├── plugin.json            清单（permissions: FileTransfer, ChatRead）
├── main.cjs               stdio JSON-RPC 协议循环 + 事件处理
├── lib/transfer.cjs       Node HTTP 上传 / Range 续传下载（纯 Node，可单测）
├── test.cjs               node --test（mock 文件服务 + main.cjs 协议驱动）
└── README.md
```

## 运行测试

```bash
node --test file-transfer/client/test.cjs
```

## 部署

把本目录（`file-transfer/client/`）复制到 `<安装目录>/ExPlugin/TYChatFileTransfer/`（`node.exe` 由主程序按 `runtime.entry`
在插件目录/系统 PATH 中查找，客户端其它示例插件同样写法），然后在插件管理中启用并信任
`FileTransfer` 权限（该权限允许读取本次连接的文件 token，即读写服务端全部文件）。
