// scripts/check.mjs —— magpie-marvis-tools 交付自检（dsh-plugin-dev §8 B2）
//
// 动态 import 真值断言 + manifest/图标合法 + 全源码无本机路径/真 token。
// 全离线：不碰 marvis 的 native SDK，不发任何网络请求。
// 用法：node scripts/check.mjs（退出码非 0 = 有失败项）

import { readFileSync, readdirSync, statSync } from "node:fs"
import { join, dirname } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, "..")

let pass = 0
let fail = 0
const ok = (name, cond, detail = "") => {
  if (cond) {
    pass += 1
    console.log(`  ✓ ${name}`)
  } else {
    fail += 1
    console.log(`  ✗ ${name}${detail ? ` —— ${detail}` : ""}`)
  }
}

// ── ① manifest ────────────────────────────────────────────────────────────
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"))
ok("package.json name = magpie-marvis-tools", pkg.name === "magpie-marvis-tools")
ok("version 是 semver", /^\d+\.\d+\.\d+$/.test(String(pkg.version ?? "")))
// 0.1.3（第五轮 W6）：版本同步守卫——README「当前版本 **X**」/ CHANGELOG 顶「## X」
// 必须与 package.json version 一致（provider check.mjs ⑧b 同款；版本号本身由主控统一收口）。
{
  const want = String(pkg.version ?? "")
  const readme = readFileSync(join(ROOT, "README.md"), "utf8")
  const rm = readme.match(/当前版本\s*\*\*(\d+\.\d+\.\d+)\*\*/)
  ok("README「当前版本」与 package.json 一致", Boolean(rm) && rm[1] === want, rm ? `现在是 ${rm[1]}，应为 ${want}` : "README 缺「当前版本 **X**」")
  const changelog = readFileSync(join(ROOT, "CHANGELOG.md"), "utf8")
  const cm = changelog.match(/^##\s+(\d+\.\d+\.\d+)/m)
  ok("CHANGELOG 顶版本与 package.json 一致", Boolean(cm) && cm[1] === want, cm ? `现在是 ${cm[1]}，应为 ${want}` : "CHANGELOG 缺「## X」顶条目")
}
ok("type = module", pkg.type === "module")
ok("main/exports 指向 index.mjs", pkg.main === "./index.mjs" && pkg.exports === "./index.mjs")
ok("engines 覆盖宿主 Node", /\^22\.19\.0 \|\| >=24\.0\.0/.test(String(pkg.engines?.node ?? "")))
ok("magpie.name 非空（GUI 显示名）", Boolean(pkg.magpie?.name))
ok("magpie.icon 是合法 data URI", /^data:image\/(png|svg\+xml);base64,[A-Za-z0-9+/=]+$/.test(String(pkg.magpie?.icon ?? "")))
ok("有 check 脚本", pkg.scripts?.check === "node scripts/check.mjs")
ok("files 含 scripts（check 随包分发）", Array.isArray(pkg.files) && pkg.files.includes("scripts"))
ok("无 providers/auth 声明（纯 tools 插件）", !pkg.magpie?.providers && !pkg.magpie?.auth)

// ── ② 入口真值（动态 import，不重抄字面量）────────────────────────────────
const entry = await import(pathToFileURL(join(ROOT, "index.mjs")).href)
const fns = Object.values(entry).filter((v) => typeof v === "function")
ok("入口只导出一个工厂", fns.length === 1, `实际 ${fns.length}`)
const plugin = await entry.MarvisToolsPlugin({}, {})
const tools = plugin?.tool ?? {}
const names = Object.keys(tools).sort()
ok("四个工具齐全", JSON.stringify(names) === JSON.stringify(["marvis_login_status", "marvis_probe", "marvis_quota", "marvis_risk_status"]))
for (const n of names) {
  const t = tools[n]
  ok(`${n}：name 正则合法`, /^[A-Za-z0-9_-]{1,48}$/.test(n))
  ok(`${n}：description 非空`, typeof t.description === "string" && t.description.trim().length > 0)
  ok(`${n}：args 是 JSON Schema 对象`, t.args?.type === "object" && t.args?.additionalProperties === false)
  ok(`${n}：execute 是函数`, typeof t.execute === "function")
}
ok("probe acknowledge const:true", tools.marvis_probe?.args?.properties?.acknowledge?.const === true)
ok("probe force 布尔（冷却强发旗标）", tools.marvis_probe?.args?.properties?.force?.type === "boolean")
ok("risk limit 1..200", tools.marvis_risk_status?.args?.properties?.limit?.minimum === 1 && tools.marvis_risk_status?.args?.properties?.limit?.maximum === 200)
ok("工厂返回仅 tool 键（纯 tools 插件）", Object.keys(plugin ?? {}).every((k) => k === "tool"))
// 0.1.4（第六轮 T6-8b / D3）：description 口径与 README 测试命令守卫
{
  const desc = String(tools.marvis_quota?.description ?? "")
  ok("quota description 配置目录口径（T6-8b：不再误导「工作目录」）",
    desc.includes("配置目录") && desc.includes("MAGPIE_CONFIG") && !desc.includes("工作目录"))
  const readmeText = readFileSync(join(ROOT, "README.md"), "utf8")
  ok("README 测试命令覆盖全部 tests/*.test.mjs（D3）",
    /--test --test-force-exit tests[\\/]\*\.test\.mjs/.test(readmeText))
}

// ── ③ 源码卫生：无本机绝对路径 / 无真 token ────────────────────────────────
function walk(dir) {
  const out = []
  for (const e of readdirSync(dir)) {
    if (e === ".git" || e === "node_modules") continue
    const p = join(dir, e)
    if (statSync(p).isDirectory()) out.push(...walk(p))
    else if (/\.(mjs|js|json|md)$/.test(e)) out.push(p)
  }
  return out
}
const files = walk(ROOT).filter((p) => !p.includes(`${join(ROOT, "scripts")}`))
// 0.1.2：同时抓单反斜杠（C:\Users / D:\DSH）、JSON 转义双反斜杠（C:\\Users）与正斜杠（C:/Users）
const localPathRe = /[A-Za-z]:[\\/]{1,2}(?:Users|DSH)|\/Users\/[a-z]/i
// R9-B11：与 provider SUSPECT 对齐——补 typ 首 JWT（任意 eyJ 头 + 长 payload 段）与
//   1_ 长 refresh；旧版只有 sk-/mv_/Bearer，src 植入真形状 JWT/refresh 会被放行。
const tokenRe = /\b(?:sk-[A-Za-z0-9]{20,}|mv_[A-Za-z0-9._-]{20,}|Bearer\s+[A-Za-z0-9._\-]{30,})|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{20,}|\b1_[A-Za-z0-9._-]{60,}/
let dirty = []
for (const f of files) {
  const text = readFileSync(f, "utf8")
  // 测试夹具允许合成假 token（脱敏回归测试要造 Bearer 串）；真 token 扫描只针对分发源码/文档
  const isTest = f.includes(`${join(ROOT, "tests")}`)
  if (localPathRe.test(text) || (!isTest && tokenRe.test(text))) dirty.push(f)
}
ok("源码/文档无本机绝对路径、无真 token（测试夹具的合成串除外）", dirty.length === 0, dirty.join(", "))

// ── ④ 关键行为真值（离线 mock，不出网）─────────────────────────────────────
const { readMarvisAccounts } = await import(pathToFileURL(join(ROOT, "src", "accounts.mjs")).href)
const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs")
const { tmpdir } = await import("node:os")
const d = mkdtempSync(join(tmpdir(), "marvis-tools-check-"))
try {
  writeFileSync(join(d, "plugin-auth.json"), JSON.stringify({
    "marvis#new": { type: "api", key: "NEW-TOKEN", refresh: "r", metadata: { openid: "openidNEW0123456789", guid: "g" } },
    "marvis#old": { access: "OLD-TOKEN", metadata: { openid: "openidOLD0123456789", guid: "g" } },
    "marvis#both": { type: "api", key: "CURRENT", access: "STALE", metadata: { openid: "openidBOTH012345678", guid: "g" } },
  }), "utf8")
  const { list } = readMarvisAccounts(d)
  ok("key 形状账号可读", list.some((a) => a.acct.accessToken === "NEW-TOKEN"))
  ok("老 access 形状兼容可读", list.some((a) => a.acct.accessToken === "OLD-TOKEN"))
  const both = list.find((a) => a.displayName === "open…5678" || a.acct.openid === "openidBOTH012345678")
  ok("新旧并存时 key 优先（不拿过期 access）", both?.acct.accessToken === "CURRENT")
  ok("credShape/hasRefresh 诊断字段在位", list.every((a) => typeof a.credShape === "string" && typeof a.hasRefresh === "boolean"))
} finally {
  rmSync(d, { recursive: true, force: true })
}

console.log(`\n  通过 ${pass} · 失败 ${fail}`)
process.exit(fail > 0 ? 1 : 0)