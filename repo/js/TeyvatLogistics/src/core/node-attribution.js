import { chebyshevDistance } from "./cooldown.js";

function increment(bucket, item, count) {
    bucket[item] = (bucket[item] ?? 0) + count;
}

function inVisit(visit, time, windowMs) {
    return visit && time >= visit.lastPickMs && time - visit.lastPickMs <= windowMs;
}

// 每条路线单独持有位置历史，窗口去重只合并访问，完整保留每次拾取的数量。
export function createNodeAttribution({ routeId, mapName, waypoints = [], catalog, routeStartUtcMs,
    radius = 4, dedupWindowMs = 5000, stalePositionMaxAgeMs = 15000 }) {
    const nodes = waypoints.filter(w => w.type !== "teleport" && w.action !== "teleport"
        && Number.isFinite(w.x) && Number.isFinite(w.y));
    const activeNodeVisits = new Map();
    const totalYields = Object.create(null);
    const incidentalYields = Object.create(null);
    const seedGains = Object.create(null);
    const nodeVisits = [];
    const uncertainItems = new Set();
    let activeVisit;
    let pickEventCount = 0;

    function nearestNode(position) {
        let closest;
        let minDistance = Infinity;
        for (const node of nodes) {
            const distance = chebyshevDistance(position, node);
            if (distance <= radius && distance < minDistance) {
                closest = node;
                minDistance = distance;
            }
        }
        return closest;
    }

    function resolveNode(position, time) {
        const posMap = position?.mapName ?? position?.MapName;
        const stamp = position?.timestampUtcMs ?? position?.TimestampUtcMs;
        // 地图不符或路线开始前的坐标属于其他路线，不能借用当前窗口归因。
        if ((posMap && mapName && posMap !== mapName) || (stamp != null && (!Number.isFinite(stamp) || stamp < routeStartUtcMs - 2000))) {
            return undefined;
        }
        const x = position?.x ?? position?.X;
        const y = position?.y ?? position?.Y;
        const snapshotUsable = Number.isFinite(x) && Number.isFinite(y) && (stamp == null || time - stamp <= stalePositionMaxAgeMs);
        if (snapshotUsable) return nearestNode({ x, y });
        // 停在节点连续采集时，导航可能暂时不再刷新位置。
        return inVisit(activeVisit, time, dedupWindowMs) ? activeVisit.waypoint : undefined;
    }

    function onPick(event) {
        if (event.dryRun === true) return;
        const pickup = catalog.resolvePickup(event);
        if (!pickup.canonicalName) return;
        pickEventCount++;
        if (pickup.kind === "seed") {
            increment(seedGains, pickup.logName, pickup.rawQty);
            return;
        }

        const { canonicalName: item, effectiveQty, qtyUncertain } = pickup;
        const time = event.pickedAtMs ?? Date.now();
        const node = resolveNode(event.position, time);
        increment(totalYields, item, effectiveQty);
        if (qtyUncertain) uncertainItems.add(item);
        if (!node) {
            activeVisit = undefined;
            increment(incidentalYields, item, effectiveQty);
            return;
        }

        let visit = activeNodeVisits.get(node.id);
        if (!inVisit(visit, time, dedupWindowMs)) {
            visit = { waypoint: node, waypointId: node.id, x: node.x, y: node.y, mapName, routeId,
                firstPickMs: time, lastPickMs: time, visitCount: 1, yields: Object.create(null),
                hasUncertainQty: false, uncertainItems: new Set() };
            activeNodeVisits.set(node.id, visit);
            nodeVisits.push(visit);
        }
        visit.lastPickMs = time;
        activeVisit = visit;
        increment(visit.yields, item, effectiveQty);
        if (qtyUncertain) {
            visit.hasUncertainQty = true;
            visit.uncertainItems.add(item);
        }
    }

    function report() {
        return {
            totalYields: { ...totalYields }, incidentalYields: { ...incidentalYields }, seedGains: { ...seedGains },
            nodeVisits: nodeVisits.map(({ waypoint, yields, uncertainItems: visitUncertainty, ...visit }) => ({
                ...visit, yields: { ...yields }, uncertainItems: new Set(visitUncertainty),
            })),
            hasUncertainQty: uncertainItems.size > 0, uncertainItems: new Set(uncertainItems), pickEventCount,
        };
    }

    return { onPick, report };
}
