import { getPriorYields } from "./route-index.js";

const ALPHA = 0.25;
const DAY_MS = 24 * 60 * 60 * 1000;

export function getCosts(state) {
    const costs = state.costs || {};
    return {
        partySwitchEwmaMs: costs.partySwitchEwmaMs ?? 8000,
        bagScanBaseEwmaMs: costs.bagScanBaseEwmaMs ?? 2500,
        bagScanPerTabEwmaMs: costs.bagScanPerTabEwmaMs ?? 4500,
    };
}

function ewma(previous, observation) {
    return previous == null ? observation : previous + ALPHA * (observation - previous);
}

export function getRouteLearning(state, route) {
    return state.routeLearning?.[route.routeId]?.[route.contentHash] || null;
}

function newMetrics() {
    return {
        sampleCount: 0, durationExecEwmaMs: null, successRateEwma: null,
        routeYieldEwma: {}, nodeYieldEwma: {}, incidentalYieldEwma: {}, yieldSampleCounts: {},
        consecutiveFailures: 0, consecutiveZeroYields: 0, isolatedUntilMs: null,
        isolationReason: null, lastRunAtMs: null,
    };
}

function setMetric(table, key, value) {
    Object.defineProperty(table, key, { value, writable: true, enumerable: true, configurable: true });
}

function own(table, item) {
    return Object.prototype.hasOwnProperty.call(table, item) ? table[item] : undefined;
}

function qty(table, item) {
    const value = Number(own(table, item));
    return Number.isFinite(value) ? Math.max(0, value) : 0;
}

// 节点数据只采用当场定位并且数量可信的事件。整路净增不能补入未知的单个节点。
function updateNodeYields(metrics, route, attribution, accepted, verified) {
    const byNode = new Map();
    const positionTotals = new Map();
    for (const visit of attribution?.nodeVisits || []) {
        const id = String(visit.waypointId);
        const node = byNode.get(id) || { visit, yields: new Map(), uncertain: new Set() };
        byNode.set(id, node);
        for (const item of visit.uncertainItems || []) node.uncertain.add(item);
        for (const [item, amount] of Object.entries(visit.yields || {})) {
            node.yields.set(item, (node.yields.get(item) || 0) + amount);
            positionTotals.set(item, (positionTotals.get(item) || 0) + amount);
            if (visit.hasUncertainQty && !visit.uncertainItems?.size && !visit.uncertainItems?.length) {
                node.uncertain.add(item);
            }
        }
    }
    for (const [id, node] of byNode) {
        const reliable = [...node.yields].filter(([item]) =>
            accepted.has(item) && !node.uncertain.has(item) &&
            (!verified.has(item) || positionTotals.get(item) <= accepted.get(item)));
        if (!reliable.length) continue;
        const previous = Object.prototype.hasOwnProperty.call(metrics.nodeYieldEwma, id)
            ? metrics.nodeYieldEwma[id] : null;
        const entry = previous || {
            x: node.visit.x, y: node.visit.y,
            mapName: node.visit.mapName || route.mapName, sampleCount: 0, yields: {},
        };
        entry.sampleCount++;
        for (const [item, amount] of reliable) setMetric(entry.yields, item, ewma(own(entry.yields, item), amount));
        setMetric(metrics.nodeYieldEwma, id, entry);
    }
}

export function recordRouteRun(state, route, observation) {
    const {
        executionMs, success, yields = {}, attribution, verifiedYields = {},
        unknownYieldItems = [], blockedYieldItems = [], finishedAtMs,
    } = observation;
    const hasUncertainQty = observation.hasUncertainQty ?? attribution?.hasUncertainQty ?? false;
    const uncertain = new Set(observation.uncertainItems || attribution?.uncertainItems || []);
    const unknown = new Set(unknownYieldItems);
    const blocked = new Set(blockedYieldItems);
    const knownVerified = new Set();
    const metrics = getRouteLearning(state, route) || newMetrics();
    const routeLearning = state.routeLearning || (state.routeLearning = {});
    const versions = Object.prototype.hasOwnProperty.call(routeLearning, route.routeId)
        ? routeLearning[route.routeId] : {};
    setMetric(versions, route.contentHash, metrics);
    setMetric(routeLearning, route.routeId, versions);

    if (metrics.isolatedUntilMs != null && metrics.isolatedUntilMs <= finishedAtMs) {
        metrics.consecutiveFailures = 0;
        metrics.consecutiveZeroYields = 0;
        metrics.isolatedUntilMs = null;
        metrics.isolationReason = null;
    }
    metrics.sampleCount++;
    metrics.lastRunAtMs = finishedAtMs;
    if (Number.isFinite(executionMs) && executionMs > 0) {
        metrics.durationExecEwmaMs = ewma(metrics.durationExecEwmaMs, executionMs);
    }
    if (typeof success === "boolean") {
        metrics.successRateEwma = ewma(metrics.successRateEwma, Number(success));
        metrics.consecutiveFailures = success ? 0 : metrics.consecutiveFailures + 1;
    }

    // 宿主不返回结果时，独立的拾取报告或背包差分仍可以证明实测产出。
    if (success !== false) {
        const measured = success === true || Number.isInteger(attribution?.pickEventCount);
        const prior = getPriorYields(route);
        const names = new Set([
            ...Object.keys(prior), ...Object.keys(metrics.routeYieldEwma),
            ...Object.keys(yields), ...Object.keys(verifiedYields),
        ]);
        const accepted = new Map();
        for (const item of names) {
            const verification = own(verifiedYields, item);
            const verified = verification === true || Number.isFinite(verification);
            if (!verified && (unknown.has(item) ||
                (hasUncertainQty && (uncertain.size === 0 || uncertain.has(item))))) continue;
            const amount = Number.isFinite(verification) ? Math.max(0, verification) : qty(yields, item);
            if (!measured && !verified && amount === 0) continue;
            accepted.set(item, amount);
            if (verified) knownVerified.add(item);
            // 部分点位未刷新时依然记录可信新节点，整路满产基准留待无阻塞样本更新。
            if (blocked.has(item) && (qty(metrics.yieldSampleCounts, item) || qty(prior, item) || amount === 0)) continue;
            setMetric(metrics.routeYieldEwma, item, ewma(own(metrics.routeYieldEwma, item), amount));
            setMetric(metrics.yieldSampleCounts, item, qty(metrics.yieldSampleCounts, item) + 1);
            const incidental = Math.min(amount, qty(attribution?.incidentalYields || {}, item));
            setMetric(metrics.incidentalYieldEwma, item, ewma(own(metrics.incidentalYieldEwma, item), incidental));
        }
        updateNodeYields(metrics, route, attribution, accepted, knownVerified);
        const anyPositive = [...accepted.values()].some(amount => amount > 0) ||
            Object.values(yields).some(amount => amount > 0);
        if (anyPositive) {
            metrics.consecutiveZeroYields = 0;
        } else if ((measured || knownVerified.size === names.size) && !unknown.size && !blocked.size && accepted.size > 0 &&
            (!hasUncertainQty || accepted.size === names.size)) {
            metrics.consecutiveZeroYields++;
        }
    } else if (success === false) {
        metrics.consecutiveZeroYields = 0;
    }
    if (metrics.consecutiveFailures >= 3 || metrics.consecutiveZeroYields >= 3) {
        metrics.isolatedUntilMs = finishedAtMs + DAY_MS;
        metrics.isolationReason = metrics.consecutiveFailures >= 3 ? "连续三次执行失败" : "连续三次可信零产出";
    }
    return metrics;
}

// 切队开销根据确实发生的换队样本更新。
export function recordPartySwitch(state, switchMs) {
    if (!Number.isFinite(switchMs) || switchMs <= 0) return;
    const costs = getCosts(state);
    costs.partySwitchEwmaMs = ewma(costs.partySwitchEwmaMs, switchMs);
    state.costs = costs;
}

// 将每次扫描的估计残差按基础开销与页签数量分配，扫描只修正这两个独立成本。
export function recordBagScan(state, scanMs, tabCount, scanCount = 1) {
    if (!Number.isFinite(scanMs) || scanMs <= 0 || !Number.isFinite(tabCount) || tabCount < 0 ||
        !Number.isFinite(scanCount) || scanCount <= 0) return;
    const costs = getCosts(state);
    const tabs = tabCount / scanCount;
    const residual = scanMs / scanCount - costs.bagScanBaseEwmaMs - tabs * costs.bagScanPerTabEwmaMs;
    const step = ALPHA * residual / (1 + tabs * tabs);
    costs.bagScanBaseEwmaMs = Math.max(0, costs.bagScanBaseEwmaMs + step);
    costs.bagScanPerTabEwmaMs = Math.max(0, costs.bagScanPerTabEwmaMs + step * tabs);
    state.costs = costs;
}
