import { computeReadyAt, recordQuota, recordRouteCooldown, recordSpatialCooldown } from "../core/cooldown.js";
import { getOrderCompleted, orderFingerprint } from "../core/demand.js";
import { getFallbackWaypoints } from "../core/route-index.js";

// 只从有产出证据的节点写 CD，背包差分的无坐标净增使用路线动作节点。
export function commitCooldowns(state, route, result, catalog, radius) {
    const located = new Set();
    function record(node, item, at) {
        const resourceGroup = catalog.getResourceGroup(item);
        const readyAtMs = computeReadyAt(at, catalog.getCooldownRule(item));
        recordSpatialCooldown(state, { routeId: route.routeId, mapName: route.mapName, x: node.x, y: node.y,
            resourceGroup, readyAtMs, updatedAtMs: at }, radius);
    }
    for (const visit of result.attribution.nodeVisits) {
        for (const item of Object.keys(visit.yields)) {
            if (result.verifiedYields[item] === 0) continue;
            record(visit, item, visit.firstPickMs);
            located.add(item);
        }
    }
    let fallback;
    for (const [item, amount] of Object.entries(result.verifiedYields)) {
        if (amount <= 0 || located.has(item)) continue;
        if (!fallback) fallback = getFallbackWaypoints(route, radius);
        const at = result.finishedAtMs;
        for (const node of fallback) record(node, item, at);
        recordRouteCooldown(state, { routeId: route.routeId, resourceGroup: catalog.getResourceGroup(item),
            readyAtMs: computeReadyAt(at, catalog.getCooldownRule(item)), updatedAtMs: at });
    }
}

// 实测结果覆盖投影。拾取事件可以推进订单，但未知基数无法推算库存绝对值。
export function commitInventory(state, result, catalog) {
    state.inventory = { ...state.inventory, ...result.observations };
    const unknown = new Set(result.unknownYieldItems);
    const names = new Set([...Object.keys(result.yields), ...unknown]);
    for (const name of names) {
        if (Object.prototype.hasOwnProperty.call(result.observations, name)) continue;
        const previous = state.inventory[name];
        const count = previous?.count;
        if (unknown.has(name) || !Number.isFinite(count)) {
            state.inventory = { ...state.inventory, [name]: { count: null, status: "unknown", observedAtMs: previous?.observedAtMs ?? null } };
        } else if (result.yields[name] > 0) {
            state.inventory = { ...state.inventory, [name]: { count: Math.min(catalog.getItemCap(name), count + result.yields[name]),
                status: "projected", observedAtMs: previous.observedAtMs } };
        }
    }
}

export function commitOrder(state, order, result, catalog) {
    if (!order) return;
    const completed = { ...getOrderCompleted(order, state.orderProgress) };
    const unknown = new Set(result.unknownYieldItems);
    for (const item of new Set(order.items.map(row => catalog.canonicalItemName(row.item)))) {
        if (unknown.has(item)) continue;
        const delta = result.changes[item] ?? result.yields[item] ?? 0;
        if (Number.isFinite(delta) && delta !== 0) {
            const existing = Object.prototype.hasOwnProperty.call(completed, item) ? completed[item] : 0;
            Object.defineProperty(completed, item, { value: Math.max(0, existing + delta), enumerable: true, writable: true, configurable: true });
        }
    }
    state.orderProgress = { ...state.orderProgress, [order.orderId]: { completed,
        fingerprint: orderFingerprint(order, catalog.canonicalItemName), updatedAt: new Date(result.finishedAtMs).toISOString() } };
}

export function commitRouteQuota(state, route, result) {
    if (!route.quotaTag) return;
    const unknown = new Set(result.unknownYieldItems);
    const observed = Object.entries(result.yields).reduce((sum, [item, qty]) => unknown.has(item) ? sum : sum + qty, 0);
    const cost = (result.success === true || observed > 0) ? (route.quotaCost ?? observed) : observed;
    recordQuota(state, route.quotaTag, cost, result.finishedAtMs);
}
