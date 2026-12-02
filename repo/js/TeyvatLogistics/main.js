import { runLogistics } from "./src/runtime/orchestrator.js";
import { createScannerAdapter } from "./src/adapters/backpack-scanner.js";
import { createPickerAdapter } from "./src/adapters/optimized-picker.js";

// 会话入口只注入宿主与适配器，编排层负责在退出时释放原生资源。
async function main() {
    try {
        await runLogistics({ host: globalThis, scannerFactory: createScannerAdapter, pickerFactory: createPickerAdapter });
    } catch (error) {
        const message = String(error?.message || error);
        log.error("提瓦特后勤司执行失败：{Message}", message);
        notification.error("提瓦特后勤司执行失败：" + message);
    }
}

// 等待异步会话结束，兼容负责接管 Promise 的 BetterGI 脚本入口。
main();
