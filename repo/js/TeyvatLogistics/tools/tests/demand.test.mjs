import test from "node:test";
import assert from "node:assert/strict";
import { createCatalog } from "../../src/core/catalog.js";
import { buildDemand, computeInitialScanItems, getInventoryCount, getOrderCompleted, orderFingerprint } from "../../src/core/demand.js";

const known = (count, observedAtMs = 100) => ({ status: "known", count, observedAtMs });
const order = items => ({ orderId: "daily", name: "采集单", items });
const goal = (items, minKeepRatio = 0.5) => ({ groups: [{ id: "材料", priority: 4, minKeepRatio, items }] });
const recipe = (item, quantity, outputQty = 1) => ({ outputQty, ingredients: [{ item, quantity }] });
const catalog = createCatalog({ itemCaps: { overrides: { 晶核: 100 } },
    materialAlias: { 名称归一: { 蒲公英籽: ["蒲公英"] } },
    recipes: { recipes: { 大麦饼: recipe("面粉", 2), 面粉: recipe("小麦", 3), 饮料: recipe("小麦", 4),
        循环甲: recipe("循环乙", 1), 循环乙: recipe("循环甲", 1) } } });

test("短期订单从净交付进度续跑，合并别名并限制背包剩余空间", () => {
    const plan = order([{ item: "晶核", quantity: 20 }, { item: "蒲公英", quantity: 2 }]);
    const progress = { daily: { completed: { 晶核: 8, 蒲公英籽: 2 }, fingerprint: orderFingerprint(plan, catalog.canonicalItemName) } };
    assert.equal(orderFingerprint({ ...plan, updatedAt: "123" }, catalog.canonicalItemName), progress.daily.fingerprint);
    assert.deepEqual(getOrderCompleted(plan, progress), { 晶核: 8, 蒲公英籽: 2 });
    const result = buildDemand({ catalog, order: plan, orderProgress: progress, inventory: { 晶核: known(94) } });
    assert.deepEqual(result.shortTerm.map(row => [row.item, row.need]), [["晶核", 6]]);
    assert.equal(result.truncations[0].requested, 12);
    assert.match(result.truncations[0].reason, /背包上限 100/);
    assert.notEqual(orderFingerprint({ ...plan, items: [{ item: "晶核", quantity: 6 }] }, catalog.canonicalItemName), progress.daily.fingerprint);
});

test("长期缺口遵守上限与保底，区分未知数量和可信零值", () => {
    const targets = goal([{ item: "晶核", target: 120, minKeepCount: 19 }, { item: "薄荷", target: 11 },
        { item: "树莓", target: 10, minKeepCount: 8 }]);
    const inventory = { 晶核: { ...known(90), status: "projected" }, 薄荷: { ...known(999), status: "unknown" }, 树莓: known(0) };
    assert.equal(getInventoryCount(inventory.薄荷), null);
    const result = buildDemand({ catalog, targets, inventory });
    assert.deepEqual(result.longTerm.map(row => [row.item, row.need, row.priority]), [["晶核", 10, 4], ["树莓", 10, 4]]);
    assert.deepEqual(result.safetyFloors, { 晶核: 60, 薄荷: 6, 树莓: 8 });
    assert.deepEqual(result.needsScan, ["薄荷"]);
});

test("配方分层展开，跨订单共用库存池并保留长期保底", () => {
    const plan = order([{ item: "大麦饼", quantity: 1 }, { item: "饮料", quantity: 1 }, { item: "循环甲", quantity: 1 }]);
    const targets = goal([{ item: "小麦", target: 10 }]);
    const inventory = { 大麦饼: known(0), 饮料: known(0), 面粉: known(1), 小麦: known(9) };
    const result = buildDemand({ catalog, order: plan, targets, inventory });
    assert.deepEqual(result.shortTerm.map(row => [row.item, row.need, row.forItem, row.source]), [["小麦", 3, "饮料", "recipe-expanded"]]);
    assert.deepEqual(result.recipePlans.map(row => [row.item, row.batches]), [["面粉", 1], ["大麦饼", 1], ["饮料", 1]]);
    assert.match(result.problems[0], /循环甲 → 循环乙 → 循环甲/);
    const withDirectRoute = buildDemand({ catalog, order: plan, targets, inventory, hasDirectRoute: name => name === "大麦饼" });
    assert.deepEqual(withDirectRoute.shortTerm.map(row => [row.item, row.need, row.source]), [["大麦饼", 1, "order"]]);
});

test("启动校准仅包含未履约且缺少新鲜库存的直接与上游物品", () => {
    const plan = order([{ item: "大麦饼", quantity: 2 }, { item: "饮料", quantity: 1 }, { item: "晶核", quantity: 1 }]);
    const targets = goal([{ item: "薄荷", target: 10 }, { item: "树莓", target: 15 }]);
    const inventory = { 大麦饼: known(1, 250), 面粉: known(4, 250), 小麦: known(5, 10), 树莓: known(9, 250), 无关: known(1, 1) };
    const progress = { daily: { completed: { 饮料: 1 } } };
    assert.deepEqual(computeInitialScanItems(plan, targets, inventory, catalog.recipes, 100, 300, catalog.canonicalItemName,
        undefined, progress), ["晶核", "薄荷"]);
    assert.deepEqual(computeInitialScanItems(plan, targets, { ...inventory, 面粉: known(1, 25) }, catalog.recipes, 100, 300,
        catalog.canonicalItemName, undefined, progress), ["面粉", "小麦", "晶核", "薄荷"]);
});
