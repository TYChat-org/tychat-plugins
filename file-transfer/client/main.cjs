'use strict';

// TYChatFileTransfer —— XPR 客户端文件传输插件（进程外，Node）。
//
// 职责（2026-12-29 起主程序不含文件传输实现，上传/下载都在这里）：
//   - 上传：工具条「文件」按钮 / `/file` 命令 / 收到 `!file` 文本 → HostFilePickOpen → 自实现 HTTP 上传 → HostFileSendAsMessage 发文件消息
//   - 下载：消息右键动作 `save-file`（保存文件到…）→ HostFilePickSave → 自实现 HTTP 下载（.part + Range 断点续传）
//   - 收到 kind=file 的入站消息 → HostFileService 取参数 → 自动下载到 downloads/（.part + Range 断点续传）
// 宿主只负责：文件服务会话参数 / 文件对话框 / 发送文件消息（详见 docs/file-transfer-contract.md）。
// 日志只写 stderr（stdout 必须留给 NDJSON 协议帧）。

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

const { uploadFile, downloadFile } = require('./lib/transfer.cjs');

const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
const log = (message) => process.stderr.write(`[TYChatFileTransfer] ${message}\n`);

let nextId = 1;
const pending = new Map();

function call(method, params) {
  return new Promise((resolve, reject) => {
    if (nextId > 0x3fffffff) nextId = 1;
    const id = nextId++;
    pending.set(id, { resolve, reject });
    send({ jsonrpc: '2.0', id, method, params: params || {} });
  });
}

const host = {
  fileService: () => call('HostFileService', {}),
  pickOpen: () => call('HostFilePickOpen', {}),
  pickSave: (suggestedName) => call('HostFilePickSave', { suggestedName: suggestedName || '' }),
  sendAsMessage: (conversationId, file) =>
    call('HostFileSendAsMessage', { conversationId, file }),
  status: (text) => call('UiStatusbarSet', { slot: 'StatusbarRight', text, ttlMs: 0 }),
};

const setStatus = (text) => host.status(text).catch(() => {});

function sanitizeFileName(name) {
  return String(name || '').replace(/[\\/:*?"<>|]/g, '_') || 'file';
}

async function uploadInteractive(conversationId) {
  try {
    const svc = await host.fileService();
    if (!svc || !svc.port) {
      await setStatus('文件服务未启用');
      return;
    }

    const picked = await host.pickOpen();
    if (!picked || !picked.path) {
      await setStatus('已取消选择文件');
      return;
    }

    const baseName = path.basename(picked.path);
    await setStatus(`正在上传 ${baseName} ...`);
    const meta = await uploadFile({
      host: svc.host,
      port: svc.port,
      token: svc.token,
      filePath: picked.path,
      onProgress: (sent, total) => {
        if (total > 0) setStatus(`上传 ${Math.floor((sent * 100) / total)}%`);
      },
    });

    await host.sendAsMessage(conversationId, meta);
    await setStatus(`已发送文件：${meta.name || baseName}`);
  } catch (err) {
    log(`上传失败：${err && err.message ? err.message : err}`);
    await setStatus(`上传失败：${err && err.message ? err.message : err}`);
  }
}

async function downloadIncoming(message) {
  try {
    const svc = await host.fileService();
    if (!svc || !svc.port) return;

    const file = message.file;
    const dir = path.join(__dirname, 'downloads');
    fs.mkdirSync(dir, { recursive: true });
    const savePath = path.join(dir, sanitizeFileName(file.name || file.id));

    await setStatus(`正在下载 ${path.basename(savePath)} ...`);
    const res = await downloadFile({
      host: svc.host,
      port: svc.port,
      token: svc.token,
      fileId: file.id,
      savePath,
      onProgress: (received, total) => {
        if (total > 0) setStatus(`下载 ${Math.floor((received * 100) / total)}%`);
      },
    });
    await setStatus(`已下载：${path.basename(res.savePath)}`);
  } catch (err) {
    log(`下载失败：${err && err.message ? err.message : err}`);
    await setStatus(`下载失败：${err && err.message ? err.message : err}`);
  }
}

async function saveFileInteractive(file) {
  try {
    const svc = await host.fileService();
    if (!svc || !svc.port) {
      await setStatus('文件服务未启用');
      return;
    }
    const suggested = sanitizeFileName(file.name || file.id || 'file');
    const picked = await host.pickSave(suggested);
    if (!picked || !picked.path) {
      await setStatus('已取消保存');
      return;
    }
    await setStatus(`正在下载 ${path.basename(picked.path)} ...`);
    const res = await downloadFile({
      host: svc.host,
      port: svc.port,
      token: svc.token,
      fileId: file.id,
      savePath: picked.path,
      onProgress: (received, total) => {
        if (total > 0) setStatus(`下载 ${Math.floor((received * 100) / total)}%`);
      },
    });
    await setStatus(`已保存：${res.savePath}`);
  } catch (err) {
    log(`保存失败：${err && err.message ? err.message : err}`);
    await setStatus(`保存失败：${err && err.message ? err.message : err}`);
  }
}

function onEvent(topic, payload) {
  if (topic !== 'ChatMessageInbound') return;
  const m = payload && payload.message;
  if (!m) return;

  if (m.kind === 'file' && m.file && m.file.id) {
    downloadIncoming(m);
    return;
  }
  if (m.text === '!file') {
    uploadInteractive(m.conversationId);
  }
}

const rl = readline.createInterface({ input: process.stdin });

rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }

  // 内核发来的请求（有 id 有 method）
  if (msg.id !== undefined && msg.method !== undefined) {
    if (msg.method === 'HostPing') {
      send({ jsonrpc: '2.0', id: msg.id, result: {} });
      return;
    }
    if (msg.method === 'HostPipelineInvoke') {
      send({ jsonrpc: '2.0', id: msg.id, result: { action: 'pass' } });
      return;
    }
    // 斜杠命令 /file（plugin.json contributes.commands）：先回包（handled）再异步上传，避免超过 5 s 请求超时
    if (msg.method === 'HostCommandInvoke') {
      const p = msg.params || {};
      if (String(p.command || '').toLowerCase() === 'file') {
        send({ jsonrpc: '2.0', id: msg.id, result: { handled: true } });
        uploadInteractive(String(p.conversationId || ''));
        return;
      }
      send({ jsonrpc: '2.0', id: msg.id, result: { handled: false } });
      return;
    }
    // 输入框工具条按钮（contributes.menus slot=ChatComposerToolbar, action=file）
    if (msg.method === 'HostUiAction') {
      const p = msg.params || {};
      send({ jsonrpc: '2.0', id: msg.id, result: {} });
      if (String(p.actionId || '') === 'file') {
        uploadInteractive(String((p.context || {}).conversationId || ''));
      }
      return;
    }
    // 消息右键动作（contributes.messageActions）：保存文件到…
    if (msg.method === 'HostMessageAction') {
      const p = msg.params || {};
      const message = p.message || {};
      const file = message.file;
      if (String(p.action || '') === 'save-file' && message.kind === 'file' && file && file.id) {
        send({ jsonrpc: '2.0', id: msg.id, result: { handled: true } });
        saveFileInteractive(file);
        return;
      }
      send({ jsonrpc: '2.0', id: msg.id, result: { handled: false } });
      return;
    }
    if (msg.method === 'HostShutdown') {
      process.exit(0);
    }
    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: '未实现' } });
    return;
  }

  // 对 host.file.* 等调用的回包
  if (msg.id !== undefined && msg.method === undefined) {
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    if (msg.error) {
      p.reject(new Error(msg.error.message || '宿主调用失败'));
    } else {
      p.resolve(msg.result || {});
    }
    return;
  }

  // 通知
  if (msg.method === 'HostShutdown') {
    process.exit(0);
  }
  if (msg.method === 'HostEvent') {
    const p = msg.params || {};
    onEvent(p.topic, p.payload);
  }
});

rl.on('close', () => process.exit(0));

// 握手（带 id 的请求写法，内核同时接受请求与通知两种写法）
send({
  jsonrpc: '2.0',
  id: 'hello',
  method: 'PluginHello',
  params: { apiVersion: 1, pluginVersion: '1.1.0' },
});
log('已启动，等待 HostWelcome');
