import { createNodeAttribution } from "../core/node-attribution.js";
import { getPriorYields } from "../core/route-index.js";

// 宿主的三种返回值分别保留显式成功、显式失败和未报告结果。
export function readRouteResult(raw) {
    if (typeof raw === "boolean") return { success: raw, message: "" };
    const success = raw?.success ?? raw?.Success;
    return { success: typeof success === "boolean" ? success : null, message: String(raw?.message ?? raw?.Message ?? "") };
}

function trustedCount(item) {
    if (item?.status === "absent") return 0;
    if (item?.status === "found" && Number.isInteger(item.count) && item.count >= 0) return item.count;
    return null;
}

// 背包观测独立于路线耗时，识别失败保留未知状态。
export async function scanInventory(scanner, items, now, warn, isCancelled) {
    const started = now();
    let result;
    try { result = await scanner.scanTargets(items, { isCancelled }); }
    catch (error) { warn("背包扫描失败：" + (error?.message || error)); }
    for (const problem of result?.problems || []) warn("背包扫描：" + problem);
    const observedAtMs = now();
    const inventory = Object.fromEntries(items.map(name => {
        const count = trustedCount(result?.items?.[name]);
        return [name, { count, status: count === null ? "unknown" : "known", observedAtMs }];
    }));
    return { inventory, ms: Math.max(0, observedAtMs - started), tabCount: Object.keys(result?.tabStatus || {}).length };
}

export async function executeRoute({ host, scanner, picker, route, provider, catalog, expectedYields, knownYields, radius, dedupWindowMs,
    now, isCancelled, deadline, minimumMsAfterPreScan, warn }) {
    const watched = route.requiresInventoryDiff ? [...new Set([
        ...Object.keys(getPriorYields(route)), ...Object.keys(knownYields || {}), ...Object.keys(expectedYields),
    ])] : [];
    const scans = [];
    const isScanCancelled = () => isCancelled() || now() >= deadline;
    if (watched.length && !isScanCancelled()) scans.push(await scanInventory(scanner, watched, now, warn, isScanCancelled));
    const before = scans[0]?.inventory || {};
    const scanStats = () => ({ scanMs: scans.reduce((sum, scan) => sum + scan.ms, 0), scanTabCount: scans.reduce((sum, scan) => sum + scan.tabCount, 0), scanCount: scans.length });
    if (isScanCancelled() || now() + minimumMsAfterPreScan > deadline) {
        return { attempted: false, observations: before, ...scanStats() };
    }

    const attribution = createNodeAttribution({ routeId: route.routeId, mapName: route.mapName, waypoints: route.waypoints,
        routeStartUtcMs: now(), catalog, radius, dedupWindowMs });
    let executionMs = 0, finishedAtMs = now();
    const runPath = async () => {
        const started = now();
        const runPathing = async path => await host.pathingScript.runFile(path);
        try { return await provider.execute(route, { runPathing }); }
        finally { finishedAtMs = now(); executionMs = Math.max(0, finishedAtMs - started); }
    };

    // 拾取运行期间只允许一个 F 交互来源。
    host.dispatcher.clearAllTriggers();
    const { result, routeError, pickerError } = await picker.runRouteWithPicker(runPath, event => attribution.onPick(event));
    const report = attribution.report();
    let { success, message } = readRouteResult(result);
    if (routeError) { success = false; message = String(routeError.message || routeError); }
    if (isCancelled()) success = null;
    if (pickerError) warn("拾取未完整观测：" + (pickerError.message || pickerError));
    if (report.hasUncertainQty) warn("拾取数量有疑问：" + [...report.uncertainItems].join("、"));

    if (watched.length && !isScanCancelled()) scans.push(await scanInventory(scanner, watched, now, warn, isScanCancelled));
    const after = scans[1]?.inventory || {};
    const yields = { ...report.totalYields }, verifiedYields = {}, changes = {};
    const unknownYieldItems = new Set(report.uncertainItems);
    if (pickerError || isCancelled()) {
        for (const name of [...Object.keys(getPriorYields(route)), ...Object.keys(expectedYields), ...Object.keys(yields)]) unknownYieldItems.add(name);
    }
    for (const name of watched) {
        const startCount = before[name]?.count ?? null;
        const endCount = after[name]?.count ?? null;
        delete yields[name];
        if (startCount === null || endCount === null) {
            unknownYieldItems.add(name);
            continue;
        }
        const delta = endCount - startCount;
        changes[name] = delta;
        yields[name] = Math.max(0, delta);
        verifiedYields[name] = yields[name];
        unknownYieldItems.delete(name);
    }
    const observations = Object.fromEntries(watched.map(name => [name,
        after[name] || { count: null, status: "unknown", observedAtMs: finishedAtMs }]));
    return { attempted: true, success, message, executionMs, finishedAtMs, yields, verifiedYields, changes, observations,
        attribution: report, unknownYieldItems: [...unknownYieldItems], ...scanStats() };
}
