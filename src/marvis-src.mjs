// marvis-src.mjs —— 只读复用平级 magpie-marvis 的实现（绝不改动它的任何文件）
//
// 为什么复用而不是复制：
//   · marvis_quota 的钱包端点/签名（businessHeaders + directFetch + BASE）与
//     marvis_probe 的直连探测（llmHeaders + BASE_V1 + expectedServedModel）都要与
//     magpie-marvis 现有实现逐字一致（任务要求照抄 / 移植）。直接 import 它的模块
//     就是最忠实的照抄，且避免把 uskey 现签所需的 native Beacon SDK 复制一份。
//   · 全部 import 都在 execute 内部惰性发生：工厂加载零副作用，工具不调用就不碰
//     marvis 的任何模块 —— 对聊天请求热路径零影响（本插件只注册 tool，不注册任何
//     chat.headers / hooks / middleware / gateway）。
//
// 依赖前提：magpie-marvis 与本插件平级放在 plugin-src/ 下，且两者都用本地路径 spec
//   就地加载（magpie plugin add 绝对路径）。可用 options.marvisDir 或环境变量
//   MARVIS_SRC_DIR 显式指到 magpie-marvis 根目录。

import { existsSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const HERE = dirname(fileURLToPath(import.meta.url))
/** 本插件根目录（src/ 的上一级） */
const PLUGIN_ROOT = join(HERE, "..")

/** 解析 magpie-marvis 根目录：options.marvisDir > env MARVIS_SRC_DIR > 平级 ../magpie-marvis */
export function resolveMarvisRoot(options = {}) {
  const explicit =
    (typeof options?.marvisDir === "string" && options.marvisDir.trim()) ||
    (typeof process.env.MARVIS_SRC_DIR === "string" && process.env.MARVIS_SRC_DIR.trim()) ||
    ""
  const root = explicit ? resolve(explicit) : resolve(join(PLUGIN_ROOT, "..", "magpie-marvis"))
  return root
}

/** 惰性 import magpie-marvis 的某个模块（相对它根目录的路径，如 src/marvis/protocol.mjs）。
 *  0.1.1：可传 requiredExports 校验导出存在性——marvis 重构改名时给 501 + 缺失清单，
 *  而不是让调用方拿到 undefined 后抛模糊的 TypeError。 */
export async function marvisModule(relPath, options = {}, requiredExports = []) {
  const root = resolveMarvisRoot(options)
  const file = join(root, relPath)
  if (!existsSync(file)) {
    throw Object.assign(
      new Error(
        `找不到 magpie-marvis 模块：${file}。本插件只读复用平级的 magpie-marvis，` +
          `请确认它与 magpie-marvis-tools 同在 plugin-src/ 下，或用 options.marvisDir / 环境变量 ` +
          `MARVIS_SRC_DIR 指到 magpie-marvis 根目录。`,
      ),
      { status: 400 },
    )
  }
  const mod = await import(pathToFileURL(file).href)
  const missing = requiredExports.filter((name) => typeof mod[name] === "undefined")
  if (missing.length > 0) {
    throw Object.assign(
      new Error(
        `magpie-marvis 模块 ${relPath} 缺少必需导出：${missing.join(", ")}。` +
          `可能是 marvis 版本重构改了导出名——请升级 magpie-marvis-tools 到兼容版本，` +
          `或用 options.marvisDir 指到兼容的 magpie-marvis（本插件 0.1.11 实测兼容 0.9.36/0.9.37/0.9.38）。`,
      ),
      { status: 501, requiredExports: missing },
    )
  }
  return mod
}