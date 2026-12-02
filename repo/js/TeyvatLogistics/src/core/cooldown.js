export function chebyshevDistance(a, b) {
    return Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y));
}

// 日历刷新按本地时间推进。恰好在刷新时刻完成采集时，等待下一次刷新。
export function computeReadyAt(completedAtMs, rule) {
    if (rule?.type === "rolling") return completedAtMs + rule.ms;
    if (rule?.type !== "daily_reset") return completedAtMs;

    const next = new Date(completedAtMs);
    next.setHours(rule.hour, 0, 0, 0);
    const remainingDays = next.getTime() > completedAtMs ? rule.count - 1 : rule.count;
    next.setDate(next.getDate() + remainingDays);
    next.setHours(rule.hour, 0, 0, 0);
    return next.getTime();
}

export function getRefreshDayKey(nowMs, hour = 4) {
    const day = new Date(nowMs);
    if (day.getHours() < hour) day.setDate(day.getDate() - 1);
    const month = String(day.getMonth() + 1).padStart(2, "0");
    const date = String(day.getDate()).padStart(2, "0");
    return `${day.getFullYear()}-${month}-${date}`;
}

function readScope(store, worldScope) {
    const scopes = store.cooldowns;
    return scopes && Object.prototype.hasOwnProperty.call(scopes, worldScope) ? scopes[worldScope] : undefined;
}

function writeScope(store, worldScope) {
    const existing = readScope(store, worldScope);
    if (existing) return existing;
    const created = { spatialNodes: [], routes: [] };
    store.cooldowns = { ...store.cooldowns, [worldScope]: created };
    return created;
}

// 路线级条目与空间条目共用世界隔离，整理过期数据时无须改变点位中心。
export function pruneCooldowns(store, nowMs) {
    for (const scope of Object.values(store.cooldowns ?? {})) {
        if (scope.spatialNodes) scope.spatialNodes = scope.spatialNodes.filter(entry => entry.readyAtMs > nowMs);
        if (scope.routes) scope.routes = scope.routes.filter(entry => entry.readyAtMs > nowMs);
    }
}

function matchesNode(a, b, radius) {
    return a.mapName === b.mapName && a.resourceGroup === b.resourceGroup && chebyshevDistance(a, b) <= radius;
}

export function recordSpatialCooldown(store, { worldScope = "self", mapName, x, y, resourceGroup, readyAtMs, routeId, updatedAtMs = Date.now() }, radius = 4) {
    pruneCooldowns(store, updatedAtMs);
    if (!Number.isFinite(readyAtMs) || readyAtMs <= updatedAtMs || !Number.isFinite(x) || !Number.isFinite(y) || !resourceGroup) return;
    const scope = writeScope(store, worldScope);
    const nodes = scope.spatialNodes ?? (scope.spatialNodes = []);
    const candidate = { mapName, x, y, resourceGroup, readyAtMs, routeId, updatedAtMs };
    let closest;
    let distance = Infinity;
    for (const entry of nodes) {
        if (!matchesNode(entry, candidate, radius)) continue;
        const separation = chebyshevDistance(entry, candidate);
        if (separation >= distance) continue;
        closest = entry;
        distance = separation;
    }
    if (closest) {
        closest.readyAtMs = Math.max(closest.readyAtMs, readyAtMs);
        if (updatedAtMs >= closest.updatedAtMs) {
            closest.routeId = routeId;
            closest.updatedAtMs = updatedAtMs;
        }
    } else {
        nodes.push(candidate);
    }
}

export function isSpatialNodeReady(store, { worldScope = "self", ...query }, nowMs, radius = 4) {
    const nodes = readScope(store, worldScope)?.spatialNodes ?? [];
    return !nodes.some(entry => entry.readyAtMs > nowMs && matchesNode(entry, query, radius));
}

export function recordRouteCooldown(store, { worldScope = "self", routeId, resourceGroup, readyAtMs, updatedAtMs = Date.now() }) {
    pruneCooldowns(store, updatedAtMs);
    if (!Number.isFinite(readyAtMs) || readyAtMs <= updatedAtMs || !routeId || !resourceGroup) return;
    const scope = writeScope(store, worldScope);
    const routes = scope.routes ?? (scope.routes = []);
    const previous = routes.find(entry => entry.routeId === routeId && entry.resourceGroup === resourceGroup);
    if (previous) {
        previous.readyAtMs = Math.max(previous.readyAtMs, readyAtMs);
        previous.updatedAtMs = Math.max(previous.updatedAtMs, updatedAtMs);
    } else {
        routes.push({ routeId, resourceGroup, readyAtMs, updatedAtMs });
    }
}

export function isRouteReady(store, { worldScope = "self", routeId, resourceGroup }, nowMs) {
    const routes = readScope(store, worldScope)?.routes ?? [];
    return !routes.some(entry => entry.readyAtMs > nowMs && entry.routeId === routeId && entry.resourceGroup === resourceGroup);
}

// 配额归属于执行时间所在的刷新日。过期日的计数不会限制下一天。
export function getRemainingQuota(store, quotaKey, nowMs, caps) {
    const cap = caps && Object.prototype.hasOwnProperty.call(caps, quotaKey) ? caps[quotaKey] : undefined;
    if (!Number.isFinite(cap) || cap < 0) return Infinity;
    const dayKey = getRefreshDayKey(nowMs);
    const used = store.dailyQuota?.dayKey === dayKey ? store.dailyQuota.used?.[quotaKey] : 0;
    return Math.max(0, cap - (Number.isFinite(used) ? used : 0));
}

export function recordQuota(store, quotaKey, amount, nowMs) {
    if (!quotaKey || !Number.isFinite(amount) || amount <= 0) return;
    const dayKey = getRefreshDayKey(nowMs);
    if (store.dailyQuota?.dayKey !== dayKey) store.dailyQuota = { dayKey, used: {} };
    const used = store.dailyQuota.used ?? (store.dailyQuota.used = {});
    const previous = Object.prototype.hasOwnProperty.call(used, quotaKey) ? used[quotaKey] : 0;
    const count = Number.isFinite(previous) ? previous : 0;
    store.dailyQuota.used = { ...used, [quotaKey]: count + Math.trunc(amount) };
}
