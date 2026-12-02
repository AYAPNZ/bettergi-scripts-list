import { readFileSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import { createCatalog, parseCooldownRule } from "../../src/core/catalog.js";

// 使用实际发行资产验证目录和识别器之间的名称契约。
const load = path => JSON.parse(readFileSync(new URL(`../../${path}`, import.meta.url), "utf8"));
const catalog = createCatalog({ materialCd: load("assets/data/material-cd.json"), materialAlias: load("assets/data/material-alias.json"),
    itemCaps: load("assets/data/item-caps.json"), defaultWeights: load("assets/data/default-weights.json"),
    resourceGroups: load("assets/data/resource-groups.json"), recipes: load("assets/data/recipes.json"),
    backpackCatalog: load("vendor/BackpackScanner/assets/meta/catalog.json") });

test("归一空白、括号和别名，保留扫描器所需的实际名称", () => {
    assert.equal(catalog.canonicalItemName("  「 冷鲜肉 」 "), "冷鲜肉");
    assert.equal(catalog.getScannerName("冷鲜肉"), "「冷鲜肉」");
    assert.equal(catalog.canonicalItemName("蒲公英"), "蒲公英籽");
    assert.equal(catalog.canonicalItemName("奇异的牙齿"), "奇异的「牙齿」");
    assert.equal(catalog.canonicalItemName("苹果酿（米卡逸闻）"), "苹果酿(米卡逸闻)");
    assert.ok(catalog.items.length >= 1782);
    assert.equal(catalog.items.find(item => item.name === "冷鲜肉").tab, "材料");
});

test("交互倍率叠加整组掉落，种子按原始数量独立计数", () => {
    assert.deepEqual(catalog.resolvePickup({ name: "月萤虫", itemName: "晶核", qty: 2, qtyUncertain: true }), {
        kind: "item", canonicalName: "晶核", multiplier: 2, rawQty: 2, effectiveQty: 4, qtyUncertain: true,
    });
    assert.equal(catalog.resolvePickup({ name: "蒲公英", qty: "无效" }).canonicalName, "蒲公英籽");
    assert.deepEqual(catalog.resolvePickup({ name: "蒲公英", qty: 2, isSeed: true, logName: "蒲公英的种子" }), {
        kind: "seed", canonicalName: "蒲公英籽", multiplier: 1, rawQty: 2, effectiveQty: 0, qtyUncertain: false, logName: "蒲公英的种子",
    });
});

test("识别料理品质、矿石上限、物理变体和默认权重", () => {
    assert.equal(catalog.getItemCap("水晶块"), 99999);
    assert.equal(catalog.getItemCap("摩拉"), Infinity);
    assert.equal(catalog.getItemCap("甜甜花"), 9999);
    assert.equal(catalog.getItemCap("大英雄的经验"), 9999);
    assert.equal(catalog.getItemCap("甜甜花酿鸡"), 2000);
    assert.equal(catalog.getItemCap("美味的甜甜花酿鸡"), 2000);
    assert.equal(catalog.getItemCap("枯焦的星蕈"), 9999);
    for (const name of ["星蕈", "活化的星蕈", "枯焦的星蕈"]) {
        assert.equal(catalog.getResourceGroup(name), "group:星蕈");
        assert.deepEqual(catalog.getCooldownRule(name), { type: "daily_reset", hour: 0, count: 1 });
    }
    assert.equal(catalog.getResourceGroup("晶核"), "item:晶核");
    assert.equal(catalog.getItemWeight("蒲公英籽"), 5);
    assert.equal(catalog.getItemWeight("晶核", { 晶核: 3.7 }), 3.7);
    assert.equal(catalog.getItemWeight("晶核", { 晶核: 0 }), 2.5);
    assert.equal(catalog.getItemWeight("水晶块"), 3);
    assert.equal(catalog.getItemWeight("白铁块"), 2.2);
    assert.equal(catalog.getItemWeight("花鳉"), 4.5);
    assert.deepEqual(catalog.getCooldownRule("花鳉"), { type: "rolling", ms: 72 * 3600000 });
    assert.deepEqual(parseCooldownRule("重新登录后刷新"), { type: "relogin" });
    assert.deepEqual(parseCooldownRule("待确认"), { type: "unknown" });
});

test("用户配方覆盖内置配方并规范原料名", () => {
    const custom = createCatalog({ materialAlias: load("assets/data/material-alias.json"), recipes: load("assets/data/recipes.json"),
        customRecipes: { recipes: { 面粉: { outputQty: 2, ingredients: [{ item: " 蒲公英 ", quantity: 3 }] } } } });
    assert.equal(custom.recipes.面粉.outputQty, 2);
    assert.deepEqual(custom.recipes.面粉.ingredients, [{ item: "蒲公英籽", quantity: 3 }]);
    assert.equal(custom.recipes.果酿饵.outputQty, 10);
});
