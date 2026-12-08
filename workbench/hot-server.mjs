/**
 * 开发模式下的后端模块热替换。
 *
 * 解决的问题：`node --watch` 对后端 .ts 是整进程重启，agent 正在跑的一轮任务会被就地断开，
 * 线程停在 running + cancelled 的矛盾状态（见 desktop/main.cjs 里的说明）。
 * 这里只重载「无状态的路由层」：用带版本号的 import 重新执行目标模块，
 * 由它再创建一个新的处理函数交回宿主，StudioService / LiveWorkspaceMonitor /
 * LiveInteractionService 等有状态实例全部原样保留，SSE 连接与进行中的任务都不中断。
 *
 * 边界：被重载模块自己 import 的其它后端模块仍走 ESM 缓存，所以只有目标文件本身
 * 的改动能在不重启的前提下生效；其余后端文件继续由 node --watch 重启（见 workbench/dev.mjs）。
 */
import { watch } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const DEFAULT_DEBOUNCE_MS = 120;

/**
 * @param {object} options
 * @param {string} options.file 要监听的模块文件
 * @param {(module: Record<string, unknown>) => unknown} options.load 用新模块创建产物（例如新的路由处理函数）
 * @param {(value: unknown) => void} [options.onSwap] 新产物创建成功后的回调
 * @param {(error: { message: string; version: number }) => void} [options.onError] 重载失败回调（旧产物继续服务）
 * @param {(message: string) => void} [options.log]
 * @param {number} [options.debounceMs]
 */
export function createHotModuleReloader({
  file,
  load,
  onSwap = () => {},
  onError = () => {},
  log = () => {},
  debounceMs = DEFAULT_DEBOUNCE_MS,
}) {
  const target = resolve(file);
  let version = 0;
  let timer = null;
  let running = false;
  let queued = false;
  let closed = false;

  async function reload() {
    if (closed) return;
    if (running) {
      queued = true;
      return;
    }
    running = true;
    version += 1;
    const current = version;
    try {
      const specifier = pathToFileURL(target).href + '?hot=' + String(current);
      const module = await import(specifier);
      const value = load(module);
      if (value === undefined || value === null) throw new Error('热替换模块没有产出可用的处理器');
      if (!closed) onSwap(value);
      log('已热替换 ' + target + '（第 ' + String(current) + ' 版）');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // 编译错误、导出改名都走这里：保留上一版继续服务，不让宿主进程倒下。
      if (!closed) onError({ message, version: current });
      log('热替换失败，继续使用上一版：' + message);
    } finally {
      running = false;
      if (queued && !closed) {
        queued = false;
        void reload();
      }
    }
  }

  const watcher = watch(target, { persistent: false }, () => {
    if (closed) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      void reload();
    }, debounceMs);
  });

  return {
    target,
    get version() {
      return version;
    },
    /** 供测试与手动触发的入口：不等文件事件，直接按当前源码重载一次。 */
    reload,
    dispose() {
      closed = true;
      if (timer) clearTimeout(timer);
      timer = null;
      watcher.close();
    },
  };
}
