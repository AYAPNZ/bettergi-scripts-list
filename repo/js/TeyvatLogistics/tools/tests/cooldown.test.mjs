import test from "node:test";
import assert from "node:assert/strict";
import { createCatalog, parseCooldownRule } from "../../src/core/catalog.js";
import { computeReadyAt, getRefreshDayKey, getRemainingQuota, isRouteReady, isSpatialNodeReady,
    recordQuota, recordRouteCooldown, recordSpatialCooldown } from "../../src/core/cooldown.js";

const at = (day, hour = 0, minute = 0) => new Date(2026, 10, day, hour, minute).getTime();

// 绝对时长与本地日历刷新各自单独计算，覆盖精确边界。
test("滚动刷新、当地零点/四点和重登规则", () => {
    const start = at(28, 23, 58);
    for (const hours of [46, 12, 24, 72]) {
        assert.equal(computeReadyAt(start, parseCooldownRule(`${hours}小时刷新`)), start + hours * 3600000);
    }
    assert.equal(computeReadyAt(start, parseCooldownRule("1次0点刷新")), at(29));
    assert.equal(computeReadyAt(start, parseCooldownRule("3次0点刷新")), at(31));
    assert.equal(computeReadyAt(at(30), parseCooldownRule("1次0点刷新")), at(31));
    assert.equal(computeReadyAt(at(30, 3, 59), parseCooldownRule("1次4点刷新")), at(30, 4));
    assert.equal(computeReadyAt(at(30, 4), parseCooldownRule("1次4点刷新")), at(31, 4));
    assert.equal(computeReadyAt(start, parseCooldownRule("重新登录刷新")), start);
});

test("空间冲突按地图、物理刷新组和世界隔离，并在到点后开放", () => {
    const store = {};
    const catalog = createCatalog({ resourceGroups: { groups: { "group:星蕈": ["星蕈", "枯焦的星蕈"] } } });
    const readyAt = at(29);
    const record = { mapName: "提瓦特", x: 100, y: 100, resourceGroup: catalog.getResourceGroup("星蕈"),
        readyAtMs: readyAt, routeId: "a.json", updatedAtMs: at(28, 23) };
    recordSpatialCooldown(store, record, 4);
    const sameGroup = { ...record, x: 104, y: 104, resourceGroup: catalog.getResourceGroup("枯焦的星蕈") };
    assert.equal(isSpatialNodeReady(store, sameGroup, readyAt - 1, 4), false);
    assert.equal(isSpatialNodeReady(store, { ...sameGroup, x: 105 }, readyAt - 1, 4), true);
    assert.equal(isSpatialNodeReady(store, { ...sameGroup, mapName: "渊下宫" }, readyAt - 1), true);
    assert.equal(isSpatialNodeReady(store, { ...sameGroup, resourceGroup: "item:禽肉" }, readyAt - 1), true);
    assert.equal(isSpatialNodeReady(store, { ...sameGroup, worldScope: "friend" }, readyAt - 1), true);
    assert.equal(isSpatialNodeReady(store, sameGroup, readyAt, 4), true);

    const previous = store.cooldowns.self.spatialNodes[0];
    recordSpatialCooldown(store, { ...sameGroup, readyAtMs: readyAt - 1, routeId: "b.json", updatedAtMs: readyAt - 1000 });
    assert.equal(store.cooldowns.self.spatialNodes.length, 1);
    assert.equal(store.cooldowns.self.spatialNodes[0], previous);
    assert.equal(previous.readyAtMs, readyAt);
    recordSpatialCooldown(store, { ...record, x: 200, readyAtMs: at(30), updatedAtMs: readyAt });
    assert.deepEqual(store.cooldowns.self.spatialNodes.map(node => node.x), [200]);
});

test("路线后备冷却按路线与资源组独立查询", () => {
    const store = {};
    const record = { routeId: "采矿.json", resourceGroup: "item:白铁块", readyAtMs: at(29), updatedAtMs: at(28) };
    recordRouteCooldown(store, record);
    assert.equal(isRouteReady(store, record, at(28)), false);
    assert.equal(isRouteReady(store, { ...record, worldScope: "other" }, at(28)), true);
    assert.equal(isRouteReady(store, { ...record, routeId: "采草.json" }, at(28)), true);
    assert.equal(isRouteReady(store, { ...record, resourceGroup: "item:水晶块" }, at(28)), true);
    assert.equal(isRouteReady(store, record, at(29)), true);
});

test("精英、小怪及禽肉的独立日配额在四点归零", () => {
    const quotas = { elite_monster: 400, common_monster: 2000, fowl_1: 200, fowl_2: 200 };
    const store = {};
    const before = at(30, 3, 59);
    const after = at(30, 4);
    assert.equal(getRefreshDayKey(before), "2026-11-29");
    assert.equal(getRefreshDayKey(after), "2026-11-30");
    recordQuota(store, "elite_monster", 395, before);
    recordQuota(store, "elite_monster", 8, before);
    recordQuota(store, "common_monster", 1780, before);
    recordQuota(store, "fowl_1", 120, before);
    assert.equal(getRemainingQuota(store, "elite_monster", before, quotas), 0);
    assert.equal(getRemainingQuota(store, "common_monster", before, quotas), 220);
    assert.equal(getRemainingQuota(store, "fowl_1", before, quotas), 80);
    assert.equal(getRemainingQuota(store, "fowl_2", before, quotas), 200);
    assert.equal(getRemainingQuota(store, "elite_monster", after, quotas), 400);
    assert.equal(getRemainingQuota(store, "common_monster", after, quotas), 2000);
    recordQuota(store, "common_monster", 3, after);
    assert.deepEqual(store.dailyQuota, { dayKey: "2026-11-30", used: { common_monster: 3 } });
});
