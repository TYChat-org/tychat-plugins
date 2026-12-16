/**
 * FileTransferServerTool 插件：Hub 文件传输服务端工具（HTTP + Range 断点续传）。
 * 能力接口契约见 docs/file-transfer-contract.md。
 *
 * 生命周期（与 Hub 的约定）：
 *   - activate(host)：只登记能力实现，不启动 HTTP —— 此时 Hub 还没监听，
 *     端口尚未确定
 *   - Hub 在 hub.start() 之后调用 provider.start(port, { maxSize }) 启动 HTTP
 *   - Hub 在 auth.ok 里继续下发 file_port / file_token / max_file_size
 *     （字段名不变，客户端零改动）
 *   - 连接断开时 Hub 调 provider.revokeToken(token)
 *   - deactivate()：停止 HTTP、清空状态
 */

import { join } from 'node:path';

import { FileService, DEFAULT_FILE_DIR, DEFAULT_MAX_FILE_SIZE } from './file-service.mjs';

/** @type {import('./file-service.mjs').FileService|null} */
let service = null;
/** @type {any} */
let hostRef = null;

export function activate(host) {
  hostRef = host;

  const dataDir = host.info().dataDir;
  if (!dataDir) {
    throw new Error('内核未提供 dataDir，无法定位文件存储目录');
  }
  const dir = join(dataDir, DEFAULT_FILE_DIR);

  host.provide('file.transfer', {
    get port() {
      return service ? service.port : 0;
    },
    get maxSize() {
      return service ? service.maxSize : 0;
    },

    issueToken(userId) {
      return service ? service.issueToken(userId) : null;
    },

    revokeToken(token) {
      if (service) service.revokeToken(token);
    },

    /**
     * 启动 HTTP 文件服务。
     * @param {number} port 0 表示随机端口
     * @param {{maxSize?: number}} [options]
     */
    async start(port, options = {}) {
      if (!service) {
        const maxSize = Number(options.maxSize ?? DEFAULT_MAX_FILE_SIZE);
        service = new FileService({
          store: host.store,
          dir,
          maxSize: Number.isFinite(maxSize) && maxSize > 0 ? maxSize : DEFAULT_MAX_FILE_SIZE,
          // FileService 的 logger 接口是 { info, error }
          logger: {
            info: (m) => host.log.info(m),
            error: (m) => host.log.error(m),
          },
        });
      }
      return service.start(port);
    },

    async stop() {
      if (service) await service.stop();
    },
  });

  host.log.info(`FileTransferServerTool 已就绪，存储目录 ${dir}`);
}

export async function deactivate() {
  if (service) {
    await service.stop();
    service = null;
  }
  hostRef = null;
}
