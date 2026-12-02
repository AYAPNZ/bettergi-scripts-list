import test from "node:test";
import assert from "node:assert/strict";
import { createCatalog } from "../../src/core/catalog.js";
import { recordQuota, recordRouteCooldown, recordSpatialCooldown } from "../../src/core/cooldown.js";
import { getCosts, getRouteLearning, recordBagScan, recordPartySwitch, recordRouteRun } from "../../src/core/learning.js";
import { phaseOneProviders, reservedProviderTypes } from "../../src/core/providers.js";
import { buildRouteIndex, getFallbackWaypoints, getPriorYields } from "../../src/core/route-index.js";
import { estimateReadyYields, selectNextRoute } from "../../src/core/scheduler.js";

const catalog = createCatalog({
    materialCd: {
        "46h特产": { 蒲公英籽: "46小时刷新" },
        "0点刷新材料": { 甜甜花: "0点刷新", 兽肉: "0点刷新", 禽肉: "0点刷新",
            松果: "0点刷新", 星蕈: "0点刷新", 枯焦的星蕈: "0点刷新" },
    },
    materialAlias: { 名称归一: { 蒲公英籽: ["蒲公英"] } },
    itemCaps: { dailyQuotas: { elite_monster: 400 }, defaults: { default: 9999 } },
    resourceGroups: { groups: { "group:星蕈": ["星蕈", "枯焦的星蕈"] } },
});

const NOW = new Date(2026, 3, 1, 12).getTime();
const pathPoint = (id, x, y = 0) => ({ id, x, y, action: "", type: "target" });
const needs = (item, need = 10, weight = 1, priority = 0) => ({ item, need, weight, priority });
const route = (id, priorYields, properties = {}) => ({
    routeId: id, relPath: `pathing/${id}.json`, contentHash: "v1", mapName: "Teyvat", waypoints: [],
    priorYields, candidateParties: ["采集队"], providerType: "pathing-collect", estimatedDurationMs: 10000,
    ...properties,
});
const choose = (routes, shortTerm = [], longTerm = [], overrides = {}) => selectNextRoute({
    routes, demand: { shortTerm, longTerm }, state: {}, catalog,
    currentParty: "采集队", nowMs: NOW, ...overrides,
});

// 目录继承使用完整路径片段，单路线覆写不影响同级文件。
test("索引节点、差分动作、路径继承、数量和规则覆写", () => {
    const data = action => JSON.stringify({ info: { map_name: "Teyvat" }, positions: [
        { id: 0, type: "teleport", x: 0, y: 0 },
        { ...pathPoint(1, 10), action },
        { ...pathPoint(2, 30), action_params: "wait(2) KEYPress ( F )" },
    ] });
    const files = [
        { relPath: "pathing/花草/蒲公英/01-蒲公英-3x2-6个.json", text: data("nahida_collect") },
        { relPath: "pathing/花草/15-甜甜花×5.json", text: data("linnea_mining") },
        { relPath: "pathing/花草甲/12肉.json", text: data("") },
        { relPath: "pathing/禽肉/路线-x9.json", text: data("") },
        { relPath: "pathing/兽肉/02-附近-6个.json", text: data("") },
        { relPath: "pathing/broken.json", text: "{}" },
    ];
    const { routes, problems } = buildRouteIndex({
        files, catalog, parties: { defaultParty: "默认队" }, routeRules: {
            directories: {
                "pathing/花草": { candidateParties: ["花草队"], quotaTag: "elite_monster", quotaCost: 15 },
                "花草/蒲公英": { candidateParties: ["风队", "备用队"], disabled: true },
            },
            routes: {
                "pathing/花草/蒲公英/01-蒲公英-3x2-6个.json": {
                    disabled: false, requiresInventoryDiff: false, declaredYields: { 蒲公英: 9 },
                },
            },
        },
    });
    const dandelion = routes.find(item => item.relPath.includes("蒲公英"));
    assert.equal(dandelion.waypoints.length, 2);
    assert.deepEqual(dandelion.candidateParties, ["风队", "备用队"]);
    assert.equal(dandelion.disabled, false);
    assert.equal(dandelion.autoRequiresInventoryDiff, true);
    assert.equal(dandelion.requiresInventoryDiff, false);
    assert.equal(dandelion.quotaTag, "elite_monster");
    assert.equal(dandelion.quotaCost, 15);
    assert.deepEqual(dandelion.priorYields, { 蒲公英籽: 6 });
    assert.deepEqual(getPriorYields(dandelion), { 蒲公英籽: 9 });
    assert.ok(dandelion.estimatedDurationMs > 10000);
    const flower = routes.find(item => item.relPath.includes("甜甜花"));
    assert.deepEqual(flower.candidateParties, ["花草队"]);
    assert.deepEqual(flower.priorYields, { 甜甜花: 5 });
    assert.equal(flower.requiresInventoryDiff, true);
    const meat = routes.find(item => item.relPath.includes("12肉"));
    assert.deepEqual(meat.candidateParties, ["默认队"]);
    assert.deepEqual(meat.priorYields, { 兽肉: 12 });
    assert.equal(meat.requiresInventoryDiff, true);
    assert.deepEqual(routes.find(item => item.relPath.includes("路线-x9")).priorYields, { 禽肉: 9 });
    assert.deepEqual(routes.find(item => item.relPath.includes("附近")).priorYields, { 兽肉: 6 });
    assert.deepEqual(problems.map(item => item.relPath), ["pathing/broken.json"]);
});

test("路线指纹忽略 JSON 格式，捕捉地图和路线点顺序；差分关键点去重", () => {
    const positions = [
        { x: 0, y: 0, action: "", id: 1, type: "teleport" },
        { x: 1, y: 1, action: "nahida_collect", id: 2, type: "path" },
        { x: 3, y: 5, action: "", id: 3, type: "target" },
        { x: 20, y: 20, action: "", id: 4, type: "path" },
    ];
    const index = (mapName, points, spaces) => buildRouteIndex({ catalog, files: [{
        relPath: "pathing/甜甜花.json", text: JSON.stringify({ positions: points, info: { map_name: mapName } }, null, spaces),
    }] }).routes[0];
    const original = index("Teyvat", positions);
    const reorderedKeys = positions.map(({ x, ...point }) => ({ ...point, x }));
    assert.equal(original.contentHash, index("Teyvat", reorderedKeys, 2).contentHash);
    assert.notEqual(original.contentHash, index("Teyvat", positions.slice().reverse()).contentHash);
    assert.notEqual(original.contentHash, index("Enkanomiya", positions).contentHash);
    assert.deepEqual(getFallbackWaypoints(original).map(point => point.id), [2]);
});

// 高价值长单让位于可执行短单。短单完全受预算限制时可以继续补库存。
test("先短期后长期，优先满足可执行的高组优先级", () => {
    const short = route("short", { 蒲公英籽: 1 }, { estimatedDurationMs: 15000 });
    const long = route("long", { 甜甜花: 20 });
    const higher = route("higher", { 松果: 1 });
    const orders = [needs("蒲公英籽")];
    const targets = [needs("甜甜花", 20, 5, 1), needs("松果", 1, 1, 2)];
    assert.equal(choose([long, short, higher], orders, targets).route, short);
    const fallback = choose([long, short, higher], orders, targets, { remainingMs: 10000 });
    assert.equal(fallback.route, higher);
    assert.equal(fallback.layer, "longTerm");
});

test("边际价值叠加副产物，库存空间和多个长期组不重复贡献", () => {
    const mono = route("mono", { 甜甜花: 10 });
    const co = route("co", { 甜甜花: 5, 禽肉: 8 });
    const targets = [needs("甜甜花", 10), needs("禽肉", 5, 3), needs("禽肉", 5, 2)];
    const candidate = choose([mono, co], [], targets);
    assert.equal(candidate.route, co);
    assert.deepEqual(candidate.usefulYields, { 甜甜花: 5, 禽肉: 5 });
    assert.equal(candidate.marginalValue, 20);
    const state = { inventory: { 禽肉: { count: catalog.getItemCap("禽肉") - 1, status: "known" } } };
    assert.equal(choose([mono, co], [], targets, { state }).route, mono);
});

test("已学节点采用逐点收益，冷启动按就绪比例，变体共享同一资源组", () => {
    const forage = route("burned", { 枯焦的星蕈: 10 }, { waypoints: [pathPoint(1, 0), pathPoint(2, 10)] });
    const state = {};
    recordSpatialCooldown(state, {
        mapName: "Teyvat", x: 4, y: 4, resourceGroup: catalog.getResourceGroup("星蕈"),
        readyAtMs: NOW + 100, routeId: "fresh", updatedAtMs: NOW,
    });
    assert.deepEqual(estimateReadyYields(forage, null, state, catalog, NOW, 4), {
        expectedYields: { 枯焦的星蕈: 5 }, blockedYieldItems: ["枯焦的星蕈"],
    });
    const learning = { routeYieldEwma: { 枯焦的星蕈: 10 }, nodeYieldEwma: {
        1: { x: 0, y: 0, yields: { 枯焦的星蕈: 8 } },
        2: { x: 10, y: 0, yields: { 枯焦的星蕈: 2 } },
    } };
    assert.deepEqual(estimateReadyYields(forage, learning, state, catalog, NOW, 4).expectedYields, { 枯焦的星蕈: 2 });
    assert.deepEqual(estimateReadyYields(forage, learning, state, catalog, NOW + 100, 4).expectedYields, { 枯焦的星蕈: 10 });
    learning.routeYieldEwma.枯焦的星蕈 = 15;
    assert.deepEqual(estimateReadyYields(forage, learning, state, catalog, NOW, 4).expectedYields, { 枯焦的星蕈: 2 });
    recordRouteCooldown(state, {
        routeId: forage.routeId, resourceGroup: catalog.getResourceGroup("星蕈"),
        readyAtMs: NOW + 200, updatedAtMs: NOW,
    });
    assert.deepEqual(estimateReadyYields(forage, learning, state, catalog, NOW + 100, 4).expectedYields, {});
});

test("共享配额缩放联产期望，预留执行器的路线不参与调度", () => {
    const monster = route("monster", { 甜甜花: 10, 禽肉: 20 }, {
        providerType: "monster-farm", quotaTag: "elite_monster", quotaCost: 12,
    });
    const later = route("later", { 甜甜花: 9999 }, { providerType: "fishing" });
    const state = {};
    recordQuota(state, "elite_monster", 397, NOW);
    const selected = choose([later, monster], [needs("甜甜花"), needs("禽肉")], [], { state });
    assert.deepEqual(selected.usefulYields, { 甜甜花: 2.5, 禽肉: 5 });
    assert.equal(selected.remainingQuota, 3);
    assert.equal(selected.provider, phaseOneProviders.get("monster-farm"));
    assert.equal(selected.provider.execute(monster, { runPathing: relPath => relPath }), monster.relPath);
    assert.ok(reservedProviderTypes.includes("fishing"));
    recordQuota(state, "elite_monster", 3, NOW);
    assert.equal(choose([monster], [needs("甜甜花")], [], { state }), null);
});

test("多候选队伍可免切换，严格预算包含换队与前后两次扫描", () => {
    const experiment = route("diff", { 甜甜花: 5, 禽肉: 2 }, {
        requiresInventoryDiff: true, candidateParties: ["备用队", "采集队"],
    });
    const opts = { resolveItemTab: name => name === "甜甜花" ? "材料" : "食物" };
    const demand = [needs("甜甜花")];
    assert.equal(choose([experiment], demand, [], { ...opts, remainingMs: 32999 }), null);
    const clustered = choose([experiment], demand, [], { ...opts, remainingMs: 33000 });
    assert.equal(clustered.party, "采集队");
    assert.equal(clustered.switchMs, 0);
    assert.equal(clustered.scanMs, 23000);
    assert.equal(clustered.execMs, 10000);
    assert.equal(choose([experiment], demand, [], { ...opts, currentParty: null, remainingMs: 40999 }), null);
    assert.equal(choose([experiment], demand, [], { ...opts, availableParties: new Set() }), null);
    assert.equal(choose([experiment], demand, [], { ...opts, excludedRouteIds: new Set(["diff"]) }), null);
});

test("探索预算限制已有实测覆盖的路线，未覆盖物品自动放行", () => {
    const tested = route("known", { 甜甜花: 1 });
    const duplicate = route("new", { 甜甜花: 10 });
    const unmet = route("unmet", { 禽肉: 10 });
    const state = {};
    recordRouteRun(state, tested, { executionMs: 10000, success: true, yields: { 甜甜花: 1 }, finishedAtMs: NOW });
    const skips = { state, remainingExploreMs: 0 };
    assert.equal(choose([duplicate, tested], [needs("甜甜花")], [], skips).route, tested);
    assert.equal(choose([duplicate, tested, unmet], [needs("甜甜花"), needs("禽肉")], [], skips).route, unmet);
    assert.equal(choose([duplicate, tested], [needs("甜甜花")], [], { state, remainingExploreMs: 10000 }).route, duplicate);
});

// 空间产量按本次总访问归并，含不可信数量的样本须先校对才能写入整路 EWMA。
test("耗时与扫描切队分别学习，仅可信产出更新，版本修改后重启学习", () => {
    const trial = route("learn", { 甜甜花: 4, 禽肉: 2 });
    const state = {};
    const first = recordRouteRun(state, trial, {
        executionMs: 10000, success: true, yields: { 甜甜花: 4, 禽肉: 2 }, finishedAtMs: NOW,
    });
    recordPartySwitch(state, 16000);
    recordBagScan(state, 30000, 2, 2);
    assert.equal(getCosts(state).partySwitchEwmaMs, 10000);
    assert.ok(getCosts(state).bagScanBaseEwmaMs > 2500);
    assert.ok(getCosts(state).bagScanPerTabEwmaMs > 4500);
    const attribution = {
        hasUncertainQty: true, uncertainItems: new Set(["甜甜花"]),
        nodeVisits: [
            { waypointId: "p", x: 1, y: 2, yields: { 甜甜花: 1, 禽肉: 2 },
                hasUncertainQty: true, uncertainItems: new Set(["甜甜花"]) },
            { waypointId: "p", x: 1, y: 2, yields: { 禽肉: 2 } },
        ],
    };
    const second = recordRouteRun(state, trial, {
        executionMs: 14000, success: true, yields: { 甜甜花: 1, 禽肉: 4 }, attribution, finishedAtMs: NOW + 1,
    });
    assert.equal(second, first);
    assert.equal(second.durationExecEwmaMs, 11000);
    assert.deepEqual(second.routeYieldEwma, { 甜甜花: 4, 禽肉: 2.5 });
    assert.deepEqual(second.nodeYieldEwma.p.yields, { 禽肉: 4 });
    assert.equal(second.nodeYieldEwma.p.sampleCount, 1);
    recordRouteRun(state, trial, {
        executionMs: 12000, success: true, yields: { 甜甜花: 1, 禽肉: 4 }, attribution,
        verifiedYields: { 甜甜花: 8 }, blockedYieldItems: ["禽肉"], finishedAtMs: NOW + 2,
    });
    assert.deepEqual(second.routeYieldEwma, { 甜甜花: 5, 禽肉: 2.5 });
    assert.deepEqual(second.nodeYieldEwma.p.yields, { 禽肉: 4 });
    assert.equal(getRouteLearning(state, { ...trial, contentHash: "v2" }), null);
});

test("三连败、可信零产出隔离一天，未知和部分冷却不计零产出", () => {
    const failed = route("broken", { 甜甜花: 1 });
    const empty = route("empty", { 甜甜花: 1 });
    const state = {};
    for (let offset = 0; offset < 3; offset++) {
        recordRouteRun(state, failed, { executionMs: 1000, success: false, finishedAtMs: NOW + offset });
        recordRouteRun(state, empty, { executionMs: 1000, success: true, unknownYieldItems: ["甜甜花"],
            finishedAtMs: NOW + offset });
    }
    assert.equal(getRouteLearning(state, failed).consecutiveFailures, 3);
    assert.equal(getRouteLearning(state, failed).isolatedUntilMs - NOW - 2, 86400000);
    assert.equal(choose([failed], [needs("甜甜花")], [], { state, nowMs: NOW + 2 }), null);
    assert.equal(getRouteLearning(state, empty).consecutiveZeroYields, 0);
    recordRouteRun(state, empty, { executionMs: 1000, success: true,
        blockedYieldItems: ["甜甜花"], finishedAtMs: NOW + 3 });
    assert.equal(getRouteLearning(state, empty).consecutiveZeroYields, 0);
    for (let offset = 4; offset < 7; offset++) {
        recordRouteRun(state, empty, { executionMs: 1000, success: true, finishedAtMs: NOW + offset });
    }
    assert.equal(getRouteLearning(state, empty).consecutiveZeroYields, 3);
    assert.match(getRouteLearning(state, empty).isolationReason, /零产出/);
    assert.equal(choose([empty], [needs("甜甜花")], [], { state, nowMs: NOW + 6 }), null);
    const expiry = getRouteLearning(state, empty).isolatedUntilMs;
    assert.equal(choose([empty], [needs("甜甜花")], [], { state, nowMs: expiry }).route, empty);
});

test("宿主返回 void 时学习确认的正收益，保留未知成功率与缺测项", () => {
    const legacy = route("legacy", { 甜甜花: 2, 禽肉: 2 });
    const state = {};
    const metrics = recordRouteRun(state, legacy, {
        executionMs: 1000, success: null, yields: { 甜甜花: 7 }, finishedAtMs: NOW,
    });
    assert.equal(metrics.successRateEwma, null);
    assert.deepEqual(metrics.routeYieldEwma, { 甜甜花: 7 });
    recordRouteRun(state, legacy, { executionMs: 1000, success: null, finishedAtMs: NOW + 1 });
    assert.equal(metrics.consecutiveZeroYields, 0);
    assert.deepEqual(metrics.routeYieldEwma, { 甜甜花: 7 });
    for (let offset = 2; offset < 5; offset++) {
        recordRouteRun(state, legacy, { executionMs: 1000, success: null,
            attribution: { pickEventCount: 0 }, finishedAtMs: NOW + offset });
    }
    assert.equal(metrics.successRateEwma, null);
    assert.equal(metrics.consecutiveZeroYields, 3);
    assert.match(metrics.isolationReason, /零产出/);
});
