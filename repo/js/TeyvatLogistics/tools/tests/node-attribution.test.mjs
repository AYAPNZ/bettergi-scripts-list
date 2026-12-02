import test from "node:test";
import assert from "node:assert/strict";
import { createCatalog } from "../../src/core/catalog.js";
import { createNodeAttribution } from "../../src/core/node-attribution.js";
import { recordSpatialCooldown } from "../../src/core/cooldown.js";

const start = 50000;
const catalog = createCatalog({ materialAlias: { 换算: { 晶核: { 月萤虫: 2 } } } });
const pos = (x, y, ms, mapName = "提瓦特") => ({ x, y, mapName, timestampUtcMs: ms });
const node = { id: "n1", x: 10, y: 20 };
const waypoints = [node, { id: "n2", x: 15, y: 20 }, { id: "tp", x: 91, y: 100, type: "teleport" }];
const create = options => createNodeAttribution({ routeId: "r.json", mapName: "提瓦特", catalog, waypoints,
    routeStartUtcMs: start, ...options });
const pick = (name, qty, elapsed, position, more = {}) => ({ name, qty, pickedAtMs: start + elapsed, position, ...more });

// 同一簇的连续拾取累计实际数量，跨窗口后才开启新访问。
test("5 秒访问窗口完整保留堆叠与联产，点位冷却合并为一条", () => {
    const attr = create();
    attr.onPick(pick("禽肉", 2, 0, pos(10, 20, start)));
    attr.onPick(pick("禽肉", 2, 2000, pos(10, 20, start + 2000)));
    attr.onPick(pick("松果", 1, 4000));
    attr.onPick(pick("月萤虫", 3, 5000, pos(10, 20, start + 5000)));
    attr.onPick(pick("松果", 3, 10000, pos(10, 20, start + 10000), { qtyUncertain: true }));
    const result = attr.report();
    assert.deepEqual(result.totalYields, { 禽肉: 4, 松果: 4, 晶核: 6 });
    assert.equal(result.nodeVisits.length, 1);
    assert.equal(result.nodeVisits[0].visitCount, 1);
    assert.equal(result.nodeVisits[0].waypointId, "n1");
    assert.deepEqual(result.nodeVisits[0].yields, result.totalYields);
    assert.equal(result.nodeVisits[0].hasUncertainQty, true);
    assert.deepEqual(result.nodeVisits[0].uncertainItems, new Set(["松果"]));
    assert.deepEqual(result.uncertainItems, new Set(["松果"]));
    assert.equal(result.hasUncertainQty, true);
    assert.equal(result.pickEventCount, 5);

    attr.onPick(pick("禽肉", 3, 15001, pos(10, 20, start + 15001)));
    const visits = attr.report().nodeVisits;
    assert.equal(visits.length, 2);
    assert.deepEqual(visits[1].yields, { 禽肉: 3 });
    const store = {};
    for (const visit of visits) {
        recordSpatialCooldown(store, { ...visit, resourceGroup: "item:禽肉", updatedAtMs: visit.lastPickMs, readyAtMs: start + 90000 });
    }
    assert.equal(store.cooldowns.self.spatialNodes.length, 1);
});

test("有效坐标远离节点时只记赶路收益，种子、传送点和干跑不会污染归因", () => {
    const attr = create();
    attr.onPick(pick("薄荷", 1, 100, pos(13, 22, start + 100)));
    attr.onPick(pick("松果", 2, 200, pos(50, 50, start + 200)));
    attr.onPick(pick("蘑菇", 1, 300));
    attr.onPick(pick("松果", 1, 400, pos(91, 100, start + 400)));
    attr.onPick(pick("薄荷", 2, 500, pos(13, 22, start + 500), { isSeed: true, logName: "薄荷的种子" }));
    attr.onPick(pick("禽肉", 9, 600, pos(13, 22, start + 600), { dryRun: true }));
    const result = attr.report();
    assert.deepEqual(result.incidentalYields, { 松果: 3, 蘑菇: 1 });
    assert.deepEqual(result.totalYields, { 薄荷: 1, 松果: 3, 蘑菇: 1 });
    assert.deepEqual(result.seedGains, { 薄荷的种子: 2 });
    assert.equal(result.nodeVisits[0].waypointId, "n2");
    assert.equal(result.pickEventCount, 5);
});

test("拒绝上一条路线与其他地图的坐标，当前路线超龄快照可附着活跃节点", () => {
    const attr = create({ stalePositionMaxAgeMs: 1000 });
    attr.onPick(pick("旧坐标", 1, 0, pos(10, 20, start - 2001)));
    attr.onPick(pick("新鲜坐标", 1, 100, { X: 10, Y: 20, MapName: "提瓦特", TimestampUtcMs: start }));
    attr.onPick(pick("超龄坐标", 1, 1200, pos(15, 20, start)));
    attr.onPick(pick("错误地图", 1, 1300, pos(10, 20, start + 1300, "层岩巨渊")));
    assert.deepEqual(attr.report().nodeVisits[0].yields, { 新鲜坐标: 1, 超龄坐标: 1 });
    assert.deepEqual(attr.report().incidentalYields, { 旧坐标: 1, 错误地图: 1 });
});
