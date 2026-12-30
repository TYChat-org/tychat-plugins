'use strict';

// TYChatFileTransfer 自测：node --test examples/ExPlugin/TYChatFileTransfer/test.cjs
// 用本地 mock HTTP 服务验证上传、下载、Range 续传、416 清理残片、服务端忽略 Range；
// 再驱动 main.cjs 验证 host.file.* 协议往返。

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { uploadFile, downloadFile } = require('./lib/transfer.cjs');

const TOKEN = 'test-token';
const PAYLOAD = Buffer.from('0123456789abcdefghij'); // 20 字节

/** 最小文件服务：POST /api/files, GET /api/files/:id（支持 Range） */
function startMockServer({ ignoreRange = false } = {}) {
  const files = new Map();
  const last = { range: null, auth: null, filename: null };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const auth = req.headers.authorization || '';
    last.auth = auth;
    if (auth !== `Bearer ${TOKEN}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/files') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        const id = `f${files.size + 1}`;
        const name = decodeURIComponent(req.headers['x-tychat-filename'] || 'file');
        files.set(id, { id, name, body });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id, name, size: body.length, mime: 'application/octet-stream', sha256: 'x' }));
      });
      return;
    }

    const m = /^\/api\/files\/([^/]+)$/.exec(url.pathname);
    if (req.method === 'GET' && m) {
      const file = files.get(decodeURIComponent(m[1]));
      if (!file) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end('{"error":"not_found"}');
        return;
      }
      const size = file.body.length;
      const rangeHeader = req.headers.range || '';
      last.range = rangeHeader || null;

      if (rangeHeader && !ignoreRange) {
        const rm = /^bytes=(\d+)-$/.exec(rangeHeader);
        if (rm) {
          const start = Number(rm[1]);
          if (start >= size) {
            res.writeHead(416, { 'Content-Range': `bytes */${size}` });
            res.end();
            return;
          }
          res.writeHead(206, {
            'Content-Type': 'application/octet-stream',
            'Content-Range': `bytes ${start}-${size - 1}/${size}`,
            'Content-Length': size - start,
            'Accept-Ranges': 'bytes',
          });
          res.end(file.body.subarray(start));
          return;
        }
      }
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': size,
        'Accept-Ranges': 'bytes',
      });
      res.end(file.body);
      return;
    }

    res.writeHead(404);
    res.end();
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        files,
        last,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tychat-filetransfer-'));
}

test('上传：带 token 与文件名请求头，返回 meta', async () => {
  const srv = await startMockServer();
  try {
    const dir = tmpDir();
    const filePath = path.join(dir, '测试 文件.txt');
    fs.writeFileSync(filePath, 'hello-upload');

    const meta = await uploadFile({
      host: '127.0.0.1',
      port: srv.port,
      token: TOKEN,
      filePath,
    });

    assert.equal(meta.name, '测试 文件.txt');
    assert.equal(meta.size, 12);
    assert.equal(srv.last.auth, `Bearer ${TOKEN}`);
    assert.equal(srv.files.get(meta.id).body.toString('utf8'), 'hello-upload');
  } finally {
    await srv.close();
  }
});

test('上传：错误 token 被拒绝（401）', async () => {
  const srv = await startMockServer();
  try {
    const dir = tmpDir();
    const filePath = path.join(dir, 'a.txt');
    fs.writeFileSync(filePath, 'x');
    await assert.rejects(
      () => uploadFile({ host: '127.0.0.1', port: srv.port, token: 'wrong', filePath }),
      /HTTP 401/,
    );
  } finally {
    await srv.close();
  }
});

test('下载：全新下载得到完整内容', async () => {
  const srv = await startMockServer();
  try {
    srv.files.set('f1', { id: 'f1', name: 'a.bin', body: PAYLOAD });
    const savePath = path.join(tmpDir(), 'out.bin');

    const res = await downloadFile({
      host: '127.0.0.1',
      port: srv.port,
      token: TOKEN,
      fileId: 'f1',
      savePath,
    });

    assert.equal(res.resumedFrom, 0);
    assert.equal(res.total, PAYLOAD.length);
    assert.deepEqual(fs.readFileSync(savePath), PAYLOAD);
    assert.equal(fs.existsSync(`${savePath}.part`), false);
  } finally {
    await srv.close();
  }
});

test('下载：已有 .part 时带 Range 续传（206 追加）', async () => {
  const srv = await startMockServer();
  try {
    srv.files.set('f1', { id: 'f1', name: 'a.bin', body: PAYLOAD });
    const savePath = path.join(tmpDir(), 'resume.bin');
    const partPath = `${savePath}.part`;
    fs.writeFileSync(partPath, PAYLOAD.subarray(0, 6));

    const res = await downloadFile({
      host: '127.0.0.1',
      port: srv.port,
      token: TOKEN,
      fileId: 'f1',
      savePath,
    });

    assert.equal(srv.last.range, 'bytes=6-');
    assert.equal(res.resumedFrom, 6);
    assert.equal(res.total, PAYLOAD.length);
    assert.deepEqual(fs.readFileSync(savePath), PAYLOAD);
    assert.equal(fs.existsSync(partPath), false);
  } finally {
    await srv.close();
  }
});

test('下载：残片比服务端文件还大（416）→ 清理残片后重下', async () => {
  const srv = await startMockServer();
  try {
    srv.files.set('f1', { id: 'f1', name: 'a.bin', body: PAYLOAD });
    const savePath = path.join(tmpDir(), 'stale.bin');
    const partPath = `${savePath}.part`;
    fs.writeFileSync(partPath, Buffer.alloc(50, 0x7a)); // 50 > 20

    const res = await downloadFile({
      host: '127.0.0.1',
      port: srv.port,
      token: TOKEN,
      fileId: 'f1',
      savePath,
    });

    assert.equal(res.resumedFrom, 0);
    assert.deepEqual(fs.readFileSync(savePath), PAYLOAD);
    assert.equal(srv.last.range, null); // 重试那次没带 Range
  } finally {
    await srv.close();
  }
});

test('下载：服务端忽略 Range 返回 200 → 整体重写而不是追加', async () => {
  const srv = await startMockServer({ ignoreRange: true });
  try {
    srv.files.set('f1', { id: 'f1', name: 'a.bin', body: PAYLOAD });
    const savePath = path.join(tmpDir(), 'norange.bin');
    const partPath = `${savePath}.part`;
    fs.writeFileSync(partPath, PAYLOAD.subarray(0, 6));

    const res = await downloadFile({
      host: '127.0.0.1',
      port: srv.port,
      token: TOKEN,
      fileId: 'f1',
      savePath,
    });

    assert.equal(res.resumedFrom, 0);
    assert.deepEqual(fs.readFileSync(savePath), PAYLOAD);
  } finally {
    await srv.close();
  }
});

test('main.cjs：收到 !file → HostFileService → HostFilePickOpen（取消）→ 状态栏提示', async () => {
  const child = spawn(process.execPath, [path.join(__dirname, 'main.cjs')], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  /** 收集子进程发来的 JSON-RPC 消息 */
  const incoming = [];
  let waiters = [];
  let buf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (!line.trim()) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      incoming.push(msg);
      const w = waiters.slice();
      waiters = [];
      for (const fn of w) fn();
    }
  });

  const feed = (obj) => child.stdin.write(JSON.stringify(obj) + '\n');
  const waitFor = (pred, ms = 5000) =>
    new Promise((resolve, reject) => {
      const deadline = Date.now() + ms;
      const timer = setTimeout(() => reject(new Error('等待子进程消息超时')), ms);
      const check = () => {
        const found = incoming.find(pred);
        if (found) return resolve(found);
        if (Date.now() > deadline) return reject(new Error('等待子进程消息超时'));
        waiters.push(check);
      };
      check();
    });

  try {
    // 等握手请求（PluginHello）
    await waitFor((m) => m.method === 'PluginHello', 4000);

    // 模拟内核推送一条文本消息事件
    feed({
      jsonrpc: '2.0',
      method: 'HostEvent',
      params: {
        topic: 'ChatMessageInbound',
        payload: { message: { id: 'm1', conversationId: '#general', text: '!file' } },
      },
    });

    const svcReq = await waitFor((m) => m.method === 'HostFileService');
    // 回复：文件服务参数
    feed({ jsonrpc: '2.0', id: svcReq.id, result: { host: '127.0.0.1', port: 1234, token: 't', maxSize: 1000 } });

    const pickReq = await waitFor((m) => m.method === 'HostFilePickOpen');
    // 回复：用户取消选择
    feed({ jsonrpc: '2.0', id: pickReq.id, result: { cancelled: true } });

    const statusReq = await waitFor(
      (m) => m.method === 'UiStatusbarSet' && /取消/.test(m.params.text),
    );
    feed({ jsonrpc: '2.0', id: statusReq.id, result: {} });

    // 正常退出
    feed({ jsonrpc: '2.0', method: 'HostShutdown', params: {} });
    await new Promise((resolve) => {
      child.once('exit', resolve);
    });
  } finally {
    try {
      child.kill();
    } catch {
      /* ignore */
    }
  }
});

test('main.cjs：HostCommandInvoke(file) 与 HostUiAction(file) → 弹文件框（取消）', async () => {
  const child = spawn(process.execPath, [path.join(__dirname, 'main.cjs')], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const incoming = [];
  let waiters = [];
  let buf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (!line.trim()) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      incoming.push(msg);
      const w = waiters.slice();
      waiters = [];
      for (const fn of w) fn();
    }
  });
  const feed = (obj) => child.stdin.write(JSON.stringify(obj) + '\n');
  const waitFor = (pred, ms = 5000) =>
    new Promise((resolve, reject) => {
      const deadline = Date.now() + ms;
      const timer = setTimeout(() => reject(new Error('等待子进程消息超时')), ms);
      const check = () => {
        const found = incoming.find(pred);
        if (found) { clearTimeout(timer); return resolve(found); }
        if (Date.now() > deadline) { clearTimeout(timer); return reject(new Error('等待子进程消息超时')); }
        waiters.push(check);
      };
      check();
    });
  const completePickCancel = async () => {
    const svcReq = await waitFor((m) => m.method === 'HostFileService');
    feed({ jsonrpc: '2.0', id: svcReq.id, result: { host: '127.0.0.1', port: 1234, token: 't', maxSize: 1000 } });
    const pickReq = await waitFor((m) => m.method === 'HostFilePickOpen');
    feed({ jsonrpc: '2.0', id: pickReq.id, result: { cancelled: true } });
    const st = await waitFor((m) => m.method === 'UiStatusbarSet' && /取消/.test(m.params.text));
    feed({ jsonrpc: '2.0', id: st.id, result: {} });
  };
  try {
    await waitFor((m) => m.method === 'PluginHello', 4000);

    // 1) /file 命令
    feed({ jsonrpc: '2.0', id: 101, method: 'HostCommandInvoke', params: { command: 'file', conversationId: '#general' } });
    const cmdRes = await waitFor((m) => m.id === 101);
    assert.equal(cmdRes.result.handled, true);
    await completePickCancel();

    // 2) ChatComposerToolbar 的「文件」按钮（HostUiAction）
    incoming.length = 0;
    feed({
      jsonrpc: '2.0', id: 202, method: 'HostUiAction',
      params: { slot: 'ChatComposerToolbar', actionId: 'file', context: { conversationId: '#general' } },
    });
    const uiRes = await waitFor((m) => m.id === 202);
    assert.deepEqual(uiRes.result, {});
    await completePickCancel();

    feed({ jsonrpc: '2.0', method: 'HostShutdown', params: {} });
    await new Promise((resolve) => { child.once('exit', resolve); });
  } finally {
    try { child.kill(); } catch { /* ignore */ }
  }
});

test('main.cjs：HostMessageAction(save-file) → HostFilePickSave → HTTP 下载到所选路径', async () => {
  const srv = await startMockServer();
  srv.files.set('f1', { id: 'f1', name: 'a.bin', body: PAYLOAD });
  const savePath = path.join(tmpDir(), 'saved.bin');
  const child = spawn(process.execPath, [path.join(__dirname, 'main.cjs')], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const incoming = [];
  const statuses = [];
  let waiters = [];
  let buf = '';
  const feed = (obj) => child.stdin.write(JSON.stringify(obj) + '\n');
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (!line.trim()) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      incoming.push(msg);
      // 状态栏请求自动回包，避免插件 await 卡住；记录文本供断言
      if (msg.method === 'UiStatusbarSet') {
        statuses.push(msg.params && msg.params.text);
        feed({ jsonrpc: '2.0', id: msg.id, result: {} });
      }
      const w = waiters.slice();
      waiters = [];
      for (const fn of w) fn();
    }
  });
  const waitFor = (pred, ms = 5000) =>
    new Promise((resolve, reject) => {
      const deadline = Date.now() + ms;
      const timer = setTimeout(() => reject(new Error('等待子进程消息超时')), ms);
      const check = () => {
        const found = incoming.find(pred);
        if (found) { clearTimeout(timer); return resolve(found); }
        if (Date.now() > deadline) { clearTimeout(timer); return reject(new Error('等待子进程消息超时')); }
        waiters.push(check);
      };
      check();
    });
  try {
    await waitFor((m) => m.method === 'PluginHello', 4000);

    // 未知动作 / 非文件消息 → handled:false
    feed({ jsonrpc: '2.0', id: 300, method: 'HostMessageAction', params: { action: 'other', message: { id: 'm0', kind: 'text', text: 'hi' } } });
    const noRes = await waitFor((m) => m.id === 300);
    assert.deepEqual(noRes.result, { handled: false });

    feed({
      jsonrpc: '2.0', id: 301, method: 'HostMessageAction',
      params: { action: 'save-file', message: { id: 'm1', kind: 'file', file: { id: 'f1', name: 'a.bin', size: PAYLOAD.length } } },
    });
    const res = await waitFor((m) => m.id === 301);
    assert.deepEqual(res.result, { handled: true });

    const svcReq = await waitFor((m) => m.method === 'HostFileService');
    feed({ jsonrpc: '2.0', id: svcReq.id, result: { host: '127.0.0.1', port: srv.port, token: TOKEN, maxSize: 1024 } });

    const pickReq = await waitFor((m) => m.method === 'HostFilePickSave');
    assert.equal(pickReq.params.suggestedName, 'a.bin');
    feed({ jsonrpc: '2.0', id: pickReq.id, result: { path: savePath } });

    await waitFor(() => statuses.some((s) => /已保存/.test(String(s || ''))), 5000);
    assert.ok(fs.existsSync(savePath));
    assert.deepEqual(fs.readFileSync(savePath), PAYLOAD);
    assert.equal(srv.last.range, null);

    feed({ jsonrpc: '2.0', method: 'HostShutdown', params: {} });
    await new Promise((resolve) => {
      if (child.exitCode !== null) resolve();
      else child.once('exit', resolve);
    });
  } finally {
    try { child.kill(); } catch { /* ignore */ }
    await srv.close();
  }
});
