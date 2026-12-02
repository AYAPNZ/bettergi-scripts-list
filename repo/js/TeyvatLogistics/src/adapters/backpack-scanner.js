import { createBackpackScanner } from "../../vendor/BackpackScanner/src/index.js";

// 背包组件使用目录原名，调度与账户始终使用归一后的名称。
export function createScannerAdapter({ host, catalog, account, ownedFoods, isCancelled, factory = createBackpackScanner }) {
    const scanner = factory({ host, assetRoot: "vendor/BackpackScanner/assets", account, backend: "auto", ownedFoods, isCancelled });
    const scannerName = name => catalog.getScannerName(name) || name;
    return {
        async scanTargets(items, options = {}) {
            const mapping = new Map([...new Set(items)].map(name => [name, scannerName(name)]));
            const result = await scanner.scanTargets({
                reuseBag: false, closeBagOnExit: true, ...options,
                items: [...new Set(mapping.values())], writeFiles: false, notify: false,
            });
            return { ...result, items: Object.fromEntries([...mapping].map(([name, exact]) => [name,
                result.items[exact] || { status: "unknown", count: null, reason: "未返回扫描结果" }])) };
        },
        resolveItemTab(name) { return scanner.resolveItemTab(scannerName(name)); },
        dispose() { return scanner.dispose(); },
    };
}
