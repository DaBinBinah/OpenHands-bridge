// OpenCode 1.x 与 Magpie 插件宿主从这里加载：只导出插件函数，不能有别的导出。
// OpenCode 2.x 走 opencode2.mjs，它会调用这里的插件。
export { OpenHandsBridgePlugin } from "./src/plugin.mjs"
