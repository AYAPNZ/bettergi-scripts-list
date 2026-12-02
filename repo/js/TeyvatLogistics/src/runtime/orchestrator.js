import { buildDemand, computeInitialScanItems, getOrderCompleted } from "../core/demand.js";
import { computeDeadline, loadCatalog, readRunSettings, RUN_REFRESH, RUN_SCAN } from "./config.js";
import { buildRouteIndex, getPriorYields } from "../core/route-index.js";
import { getRouteLearning, recordBagScan, recordPartySwitch, recordRouteRun } from "../core/learning.js";
import { selectNextRoute } from "../core/scheduler.js";
import { createStorage, sanitizeAccountName } from "./storage.js";
import { createPartyController } from "./party-controller.js";
import { executeRoute, scanInventory } from "./route-executor.js";
import { commitCooldowns, commitInventory, commitOrder, commitRouteQuota } from "./run-ledger.js";
import { pruneCooldowns } from "../core/cooldown.js";

const STOCK_MAX_AGE_MS = 6 * 60 * 60 * 1000;

function describeYields(table) {
    return Object.entries(table).filter(([, qty]) => qty > 0).map(([item, qty]) => `${item}×${qty}`).join("、") || "无";
}

function orderSummary(order, state, catalog) {
    if (!order) return "未选短期订单";
    const completed = getOrderCompleted(order, state.orderProgress);
    const totals = new Map();
    for (const row of order.items) {
        const name = catalog.canonicalItemName(row.item), amount = Math.max(0, Math.trunc(Number(row.quantity) || 0));
        totals.set(name, (totals.get(name) || 0) + amount);
    }
    const requested = [...totals.values()].reduce((sum, qty) => sum + qty, 0);
    const delivered = [...totals].reduce((sum, [name, qty]) => sum + Math.min(qty, completed[name] || 0), 0);
    return `订单「${order.name || order.orderId}」${delivered}/${requested}`;
}

// 会话先校准必要库存，再逐条结算。任一状态写入失败时停止继续操作游戏。
export async function runLogistics({ host, scannerFactory, pickerFactory, now = Date.now }) {
    const startedAt = now();
    const options = readRunSettings(host.settings || {});
    const storage = createStorage(host.file);
    const info = text => host.log?.info?.(text);
    const warnings = new Set();
    const warn = text => {
        if (warnings.has(text)) return;
        warnings.add(text);
        host.log?.warn?.(text);
    };
    storage.initialize();
    const catalog = loadCatalog(storage.readJson);
    const parties = storage.readJson("local/parties.json", {});
    const rules = storage.readJson("local/route-rules.json", {});
    const userOverrides = storage.readJson("local/weights.json", {});
    const { routes, problems } = buildRouteIndex({ files: storage.listRoutes(), catalog, parties, routeRules: rules });
    for (const problem of problems) warn(`${problem.relPath}：${problem.message}`);
    if (options.runMode === RUN_REFRESH) {
        storage.syncSettings();
        info(`已同步下拉列表。路线 ${routes.length} 条，差分 ${routes.filter(r => r.requiresInventoryDiff).length} 条，禁用 ${routes.filter(r => r.disabled).length} 条，缺少队伍 ${routes.filter(r => !r.disabled && !r.candidateParties.length).length} 条。`);
        return { routes, warnings: [...warnings] };
    }

    const account = sanitizeAccountName(options.accountName);
    const order = storage.readOrder(options.orderFile), targets = storage.readTargets(options.targetFile);
    const ledger = storage.openAccount(account), { state } = ledger;
    const deadline = computeDeadline(startedAt, options);
    const token = host.dispatcher.getLinkedCancellationToken();
    const isCancelled = () => !!(token?.isCancellationRequested ?? token?.IsCancellationRequested);
    const withinBudget = () => now() < deadline && !isCancelled();
    const scanner = scannerFactory({ host, catalog, account, isCancelled });
    let picker;

    try {
        const direct = new Set(routes.filter(route => !route.disabled && route.candidateParties.length &&
            (route.providerType === "pathing-collect" || route.providerType === "monster-farm"))
            .flatMap(route => [
                ...Object.keys(getPriorYields(route)),
                ...Object.entries(getRouteLearning(state, route)?.routeYieldEwma || {}).filter(([, qty]) => qty > 0).map(([item]) => item),
            ]));
        const hasDirectRoute = item => direct.has(item);
        const calibration = options.runMode === RUN_SCAN;
        const initialItems = computeInitialScanItems(order, targets, calibration ? {} : state.inventory,
            catalog.recipes, STOCK_MAX_AGE_MS, now(), catalog.canonicalItemName, hasDirectRoute, calibration ? {} : state.orderProgress);
        if (initialItems.length && withinBudget()) {
            const first = await scanInventory(scanner, initialItems, now, warn, () => !withinBudget());
            state.inventory = { ...state.inventory, ...first.inventory };
            if (first.tabCount && !isCancelled()) recordBagScan(state, first.ms, first.tabCount);
            ledger.save();
            const known = Object.values(first.inventory).filter(value => value.count !== null).length;
            info(`定向校准 ${initialItems.length} 种物品，确认 ${known} 种，未知 ${initialItems.length - known} 种。`);
        }
        if (calibration) return { state, initialItems, warnings: [...warnings] };

        const controller = createPartyController({ host, config: parties, isCancelled, now, warn });
        if (withinBudget() && (order || targets) && routes.some(route => !route.disabled && route.candidateParties.length)) {
            await controller.detect();
        }
        const availableParties = new Set(routes.flatMap(route => route.candidateParties));
        const excludedRouteIds = new Set();
        const totalYields = new Map(), uncertainYields = new Map(), seedGains = new Map();
        let explorationRemaining = options.exploreRatio === 0 ? 0 : (deadline - startedAt) * options.exploreRatio;
        let learned = 0, routeCount = 0;
        const add = (table, name, qty) => table.set(name, (table.get(name) || 0) + qty);

        while (withinBudget()) {
            const demand = buildDemand({ order, targets, inventory: state.inventory, orderProgress: state.orderProgress,
                catalog, hasDirectRoute, userOverrides });
            for (const problem of demand.problems) warn(typeof problem === "string" ? problem : problem.reason || JSON.stringify(problem));
            for (const truncation of demand.truncations) warn(typeof truncation === "string" ? truncation : truncation.reason || JSON.stringify(truncation));
            if (demand.needsScan?.length) warn("库存仍未知：" + demand.needsScan.join("、"));
            const candidate = selectNextRoute({ routes, demand, state, catalog, availableParties, excludedRouteIds,
                currentParty: controller.currentParty, remainingMs: deadline - now(), remainingExploreMs: explorationRemaining,
                nowMs: now(), radius: options.radius, userOverrides, resolveItemTab: name => scanner.resolveItemTab(name) });
            if (!candidate) break;

            const { route } = candidate;
            const before = now();
            const party = await controller.ensure([candidate.party], () => withinBudget() && now() + candidate.totalMs <= deadline);
            if (!party.ok) {
                availableParties.delete(candidate.party);
                if (!isCancelled()) warn(`本次无法使用队伍「${candidate.party}」，已尝试其余候选。`);
                continue;
            }
            if (party.switched) recordPartySwitch(state, party.switchMs);
            if (!withinBudget() || now() + candidate.totalMs - candidate.switchMs > deadline) break;

            const previous = getRouteLearning(state, route);
            if (!picker) picker = pickerFactory({ host, config: options.pickerConfig, isCancelled, now });
            info(`${candidate.layer === "shortTerm" ? "短期订单" : "长期目标"} · ${route.relPath} · ${candidate.party}`);
            const result = await executeRoute({ host, scanner, picker, route, provider: candidate.provider, catalog,
                expectedYields: candidate.expectedYields, knownYields: previous?.routeYieldEwma, radius: options.radius,
                dedupWindowMs: options.dedupWindowMs, now, isCancelled, deadline,
                minimumMsAfterPreScan: candidate.execMs + candidate.scanMs / 2, warn });
            if (result.scanCount && result.scanTabCount && withinBudget()) {
                recordBagScan(state, result.scanMs, result.scanTabCount, result.scanCount);
            }
            if (!result.attempted) {
                state.inventory = { ...state.inventory, ...result.observations };
                ledger.save();
                break;
            }

            routeCount++;
            if (!previous) learned++;
            if (result.success === false) warn(`路线失败：${route.relPath}${result.message ? " · " + result.message : ""}`);
            if (result.success === null && !isCancelled()) warn(`宿主未报告路线结果：${route.relPath}`);
            commitCooldowns(state, route, result, catalog, options.radius);
            commitInventory(state, result, catalog);
            commitOrder(state, order, result, catalog);
            commitRouteQuota(state, route, result);
            recordRouteRun(state, route, { ...result, blockedYieldItems: candidate.blockedYieldItems });
            pruneCooldowns(state, now());
            ledger.save();

            const unknown = new Set(result.unknownYieldItems);
            for (const [item, qty] of Object.entries(result.yields)) add(unknown.has(item) ? uncertainYields : totalYields, item, qty);
            for (const [item, qty] of Object.entries(result.attribution.seedGains)) add(seedGains, item, qty);
            const gained = Object.keys(candidate.usefulYields).some(item => !unknown.has(item) && result.yields[item] > 0);
            if (!gained || result.success === false) excludedRouteIds.add(route.routeId);
            if (candidate.exploratory) explorationRemaining -= Math.max(0, now() - before);
        }

        const elapsedMs = Math.max(0, now() - startedAt);
        const confirmed = Object.fromEntries(totalYields);
        const summary = `${orderSummary(order, state, catalog)}。路线 ${routeCount} 条，新增学习 ${learned} 条，用时 ${(elapsedMs / 1000).toFixed(1)} 秒。确认收益 ${describeYields(confirmed)}。`;
        info(summary);
        if (uncertainYields.size) info("待复核的拾取估计：" + describeYields(Object.fromEntries(uncertainYields)));
        if (seedGains.size) info("种子：" + describeYields(Object.fromEntries(seedGains)));
        const ending = isCancelled() ? "已取消" : now() >= deadline ? "已达截止时间" : "调度结束";
        host.notification?.send?.(`提瓦特后勤司 · ${ending}\n${summary}${warnings.size ? `\n${warnings.size} 条提示，详见日志。` : ""}`);
        return { state, routeCount, learned, elapsedMs, totalYields: confirmed, warnings: [...warnings] };
    } finally {
        try { if (picker) await picker.close(); }
        finally { await scanner.dispose(); }
    }
}
