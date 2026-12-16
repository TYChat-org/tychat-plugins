'use strict';

// 纯 Node 文件传输实现：HTTP 上传 + Range 断点续传下载。
// 协议对齐服务端 FileTransferServerTool（docs/file-transfer-contract.md）：
//   POST /api/files              Bearer token；body=文件字节；X-TyChat-Filename: encodeURIComponent(name)
//   GET  /api/files/:id          Bearer token；Range: bytes=<offset>- → 206 / 200（忽略 Range）/ 416（残片失效）
// 不依赖 Qt，也不依赖宿主 SDK；宿主只负责弹文件对话框、提供 token/端口、发送文件消息。

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

/**
 * 上传本地文件。
 * @returns {Promise<{id:string,name:string,size:number,mime?:string,sha256?:string}>}
 */
function uploadFile({ host, port, token, filePath, onProgress }) {
  return new Promise((resolve, reject) => {
    let stat;
    try {
      stat = fs.statSync(filePath);
    } catch (err) {
      reject(new Error(`无法读取文件：${filePath}`));
      return;
    }

    const headers = {
      Authorization: `Bearer ${token}`,
      'X-TyChat-Filename': encodeURIComponent(path.basename(filePath)),
      'Content-Type': 'application/octet-stream',
      'Content-Length': stat.size,
    };

    const req = http.request(
      { host, port, method: 'POST', path: '/api/files', headers, timeout: 30000 },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode !== 200) {
            reject(new Error(`上传失败（HTTP ${res.statusCode}）：${body.slice(0, 200)}`));
            return;
          }
          try {
            resolve(JSON.parse(body));
          } catch {
            reject(new Error('上传响应不是合法 JSON'));
          }
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('上传超时')));
    req.on('error', reject);

    let sent = 0;
    const stream = fs.createReadStream(filePath);
    stream.on('error', (err) => {
      req.destroy();
      reject(err);
    });
    stream.on('data', (chunk) => {
      sent += chunk.length;
      if (onProgress) onProgress(sent, stat.size);
    });
    stream.pipe(req);
  });
}

/** 从 "bytes 8-19/20" 里取总大小 */
function parseTotal(contentRange) {
  if (!contentRange) return 0;
  const m = /\/(\d+)\s*$/.exec(String(contentRange));
  return m ? Number(m[1]) : 0;
}

/**
 * 下载文件到 savePath，支持断点续传：
 *   - 已存在 `<savePath>.part` 且有内容 → 带 Range 续传；206 追加、200 截断重下、416 清理残片后重试一次
 *   - 成功后把 .part 改名为 savePath；失败保留 .part 供下次续传
 * @returns {Promise<{savePath:string, resumedFrom:number, total:number}>}
 */
function downloadFile({ host, port, token, fileId, savePath, onProgress }) {
  const partPath = `${savePath}.part`;
  try {
    fs.mkdirSync(path.dirname(savePath), { recursive: true });
  } catch {
    /* 由后面的错误处理接管 */
  }

  let existing = 0;
  try {
    existing = fs.statSync(partPath).size;
  } catch {
    existing = 0;
  }

  const attempt = (offset, allowRetry) =>
    new Promise((resolve, reject) => {
      const headers = { Authorization: `Bearer ${token}` };
      if (offset > 0) headers.Range = `bytes=${offset}-`;

      const req = http.request(
        {
          host,
          port,
          method: 'GET',
          path: `/api/files/${encodeURIComponent(fileId)}`,
          headers,
          timeout: 30000,
        },
        (res) => {
          if (res.statusCode === 416) {
            res.resume();
            if (allowRetry) {
              // 本地残片比服务端文件大（文件被换过）：清掉残片从头下
              try {
                fs.rmSync(partPath, { force: true });
              } catch {
                /* ignore */
              }
              attempt(0, false).then(resolve, reject);
            } else {
              reject(new Error('文件已变化（HTTP 416）'));
            }
            return;
          }

          if (res.statusCode !== 200 && res.statusCode !== 206) {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () =>
              reject(
                new Error(
                  `下载失败（HTTP ${res.statusCode}）：${Buffer.concat(chunks).toString('utf8').slice(0, 200)}`,
                ),
              ),
            );
            return;
          }

          const resumed = res.statusCode === 206;
          const startOffset = resumed ? offset : 0;
          const total = resumed
            ? parseTotal(res.headers['content-range'])
            : Number(res.headers['content-length'] || 0);

          const out = fs.createWriteStream(partPath, { flags: resumed ? 'a' : 'w' });
          let received = startOffset;

          res.on('data', (chunk) => {
            received += chunk.length;
            if (onProgress) onProgress(received, total || received);
          });
          res.on('error', (err) => {
            out.destroy();
            reject(err);
          });
          out.on('error', reject);
          out.on('finish', () => {
            try {
              fs.renameSync(partPath, savePath);
            } catch (err) {
              reject(err);
              return;
            }
            resolve({ savePath, resumedFrom: startOffset, total: total || received });
          });
          res.pipe(out);
        },
      );
      req.on('timeout', () => req.destroy(new Error('下载超时')));
      req.on('error', reject);
      req.end();
    });

  return attempt(existing, true);
}

module.exports = { uploadFile, downloadFile, parseTotal };
