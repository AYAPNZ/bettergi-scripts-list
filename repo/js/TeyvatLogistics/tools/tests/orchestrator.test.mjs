import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createScannerAdapter } from "../../src/adapters/backpack-scanner.js";
import { createPickerAdapter } from "../../src/adapters/optimized-picker.js";
import { runLogistics } from "../../src/runtime/orchestrator.js";
import { createStorage, sanitizeAccountName } from "../../src/runtime/storage.js";
import { readRouteResult } from "../../src/runtime/route-executor.js";
import { computeDeadline, RUN_REFRESH, RUN_SCAN } from "../../src/runtime/config.js";

const regular = "pathing/采集/星蕈-3个.json";
const nahida = "pathing/采集/小灯草-2个.json";
const linnea = "pathing/采集/白铁块-4个.json";
const statePath = "local/accounts/主账户.json";

// 文件、路线、背包和拾取事件沿真实适配器入口注入，全程不调用图像或游戏宿主。
function createFixture() {
    const files = new Map();
    const dirs = new Set(["pathing", "pathing/采集", "local", "local/orders", "local/targets", "local/accounts"]);
    function store(path, value) { files.set(path, JSON.stringify(value)); }
    for (const relative of ["settings.json", "assets/data/material-cd.json", "assets/data/material-alias.json", "assets/data/item-caps.json",
        "assets/data/default-weights.json", "assets/data/resource-groups.json", "assets/data/recipes.json", "vendor/BackpackScanner/assets/meta/catalog.json"]) {
        files.set(relative, readFileSync(new URL("../../" + relative, import.meta.url), "utf8"));
    }
    const trace = [];
    const actual = { 星蕈: 12, 小灯草: 7, 白铁块: 0 };
    const routeSpecs = {
        [regular]: { item: "星蕈", action: "", qty: 3, x: 10 },
        [nahida]: { item: "小灯草", action: "nahida_collect", qty: 2, x: 30 },
        [linnea]: { item: "白铁块", action: "linnea_mining", qty: 4, x: 60 },
    };
    for (const [path, route] of Object.entries(routeSpecs)) {
        store(path, { info: { map_name: "Teyvat" }, positions: [
            { type: "teleport", x: route.x - 2, y: 20 },
            { id: 7, type: "target", x: route.x, y: 20, action: route.action },
        ] });
    }
    store("local/orders/真实订单.json", { version: 1, orderId: "test-order", name: "试运行订单", items: [
        { item: "星蕈", quantity: 3, priority: 5 }, { item: "小灯草", quantity: 2, priority: 4 }, { item: "白铁块", quantity: 4 },
    ] });
    store("local/parties.json", { defaultParty: "采集队", parties: [{ name: "采集队", members: ["纳西妲", "莉奈娅"] }] });
    const events = [];
    const token = { isCancellationRequested: false };
    let clock = new Date(2026, 11, 3, 12).getTime();
    let current = null;
    const host = {
        settings: { accountName: "主账户", orderFile: "真实订单", timeBudgetMinutes: "0.25", exploreRatio: "0" },
        log: { warn: text => trace.push(["warning", text]), info: text => trace.push(["info", text]) },
        notification: { send: text => trace.push(["notify", text]) },
        file: {
            isExists: path => files.has(path) || dirs.has(path),
            isFolder: path => dirs.has(path),
            createDirectory(path) { dirs.add(path); return true; },
            readPathSync(path) { return [...dirs, ...files.keys()].filter(entry => entry.slice(0, entry.lastIndexOf("/")) === path && entry.includes("/"))
                .map(entry => entry.replace(/\//g, "\\")); },
            readTextSync(path) { return files.get(path) || ""; },
            writeTextSync(path, content) { files.set(path, content); trace.push(["write", path]); return true; },
            readImageMatSync(path) { return path; },
        },
        genshin: {
            async returnMainUi() {},
            async switchParty(name) { trace.push(["switch", name]); clock += 250; return true; },
        },
        getAvatars: () => ["莉奈娅", "纳西妲"],
        dispatcher: {
            getLinkedCancellationToken: () => token,
            clearAllTriggers: () => trace.push(["clear"]),
        },
        pathingScript: {
            async runFile(path) {
                trace.push(["route", path]);
                const route = routeSpecs[path];
                current = route;
                clock += 1000;
                actual[route.item] += route.qty;
                if (!route.action) events.push({ name: route.item, qty: route.qty,
                    position: { X: route.x, Y: 20, MapName: "Teyvat", TimestampUtcMs: clock } });
                await Promise.resolve();
                current = null;
                return path === nahida ? { Success: true, Message: "已到达" } : true;
            },
        },
        async sleep() {},
    };

    function scannerFactory(options) {
        return createScannerAdapter({ ...options, factory(config) {
            assert.equal(config.assetRoot, "vendor/BackpackScanner/assets");
            return {
                async scanTargets(options) {
                    assert.equal(options.writeFiles, false);
                    assert.equal(options.notify, false);
                    assert.equal(options.closeBagOnExit, true);
                    assert.equal(options.reuseBag, false);
                    assert.equal(current, null);
                    trace.push(["scan", options.items]);
                    clock += 500;
                    const counts = Object.fromEntries(options.items.map(item => {
                        const count = actual[item];
                        if (count === undefined) return [item, { count: null, status: "unknown" }];
                        return [item, { count: count || null, status: count ? "found" : "absent" }];
                    }));
                    return { items: counts, tabStatus: { 材料: "complete" }, problems: [] };
                },
                resolveItemTab: () => "材料",
                dispose: () => trace.push(["scanner-close"]),
            };
        } });
    }

    function pickerFactory(options) {
        return createPickerAdapter({ ...options, factory(settings, hooks) {
            trace.push(["picker-new"]);
            assert.equal(settings.saveReport, false);
            assert.equal(hooks.runtime.file.readImageMatSync("assets/mojang-atlas.png"), "assets/mojang-atlas.png");
            hooks.runtime.file.writeTextSync("learned-templates.json", "[]", false);
            assert.equal(hooks.runtime.file.readTextSync("learned-templates.json"), "[]");
            return {
                async tick() {
                    hooks.checkCancelled();
                    for (const event of events.splice(0)) hooks.onPick(event);
                },
                close: () => trace.push(["picker-close"]),
            };
        } });
    }
    return { host, files, store, trace, actual, routeSpecs, token,
        run: () => runLogistics({ host, scannerFactory, pickerFactory, now: () => clock }) };
}

test("正常调度按预算跨会话续跑，复用拾取器并结算两种背包差分路线", async () => {
    const { run, host, files, trace } = createFixture();
    const first = await run();
    assert.equal(first.routeCount, 1);
    assert.deepEqual(first.totalYields, { 星蕈: 3 });
    assert.equal(first.state.inventory.星蕈.count, 15);
    assert.equal(first.state.inventory.星蕈.status, "projected");
    assert.deepEqual(JSON.parse(files.get(statePath)).orderProgress["test-order"].completed, { 星蕈: 3 });

    host.settings.timeBudgetMinutes = "2";
    const second = await run();
    assert.equal(second.routeCount, 2);
    assert.deepEqual(second.totalYields, { 小灯草: 2, 白铁块: 4 });
    assert.deepEqual(second.state.orderProgress["test-order"].completed, { 星蕈: 3, 小灯草: 2, 白铁块: 4 });
    assert.equal(second.state.inventory.白铁块.count, 4);
    assert.equal(second.state.inventory.白铁块.status, "known");
    assert.deepEqual(trace.filter(([kind]) => kind === "route").map(([, path]) => path), [regular, nahida, linnea]);
    assert.equal(trace.filter(([kind]) => kind === "switch").length, 0);
    assert.equal(trace.filter(([kind]) => kind === "picker-new").length, 2);
    assert.equal(trace.filter(([kind]) => kind === "picker-close").length, 2);
    assert.equal(trace.filter(([kind]) => kind === "scanner-close").length, 2);
    assert.equal(trace.filter(([kind]) => kind === "clear").length, 3);
    assert.deepEqual(trace.filter(([kind]) => kind === "scan").map(([, items]) => items),
        [["星蕈", "小灯草", "白铁块"], ["小灯草"], ["小灯草"], ["白铁块"], ["白铁块"]]);
    assert.ok(files.has("local/picker-learned-templates.json"));
    assert.ok(!files.has("learned-templates.json") && !files.has("summary.txt") && !files.has("results.json"));
    for (const path of [regular, nahida, linnea]) {
        const sample = Object.values(second.state.routeLearning[path])[0];
        assert.equal(sample.durationExecEwmaMs, 1000);
        assert.equal(sample.sampleCount, 1);
    }
    assert.equal(Object.values(second.state.routeLearning[regular])[0].nodeYieldEwma[7].yields.星蕈, 3);
    assert.equal(second.state.cooldowns.self.spatialNodes.length, 3);
    assert.equal(second.state.cooldowns.self.routes.length, 2);
    assert.match(trace.filter(([kind]) => kind === "notify").at(-1)[1], /9\/9/);
});

test("刷新与校准独立运行，扫描未知值保持 null，损坏账户不覆盖", async () => {
    const { run, host, files, actual, trace } = createFixture();
    host.settings.runMode = RUN_REFRESH;
    const refresh = await run();
    assert.equal(refresh.routes.filter(route => route.requiresInventoryDiff).length, 2);
    assert.ok(JSON.parse(files.get("settings.json")).find(row => row.name === "orderFile").options.includes("真实订单"));
    assert.ok(!trace.some(([kind]) => kind === "scan" || kind === "route"));
    host.settings.runMode = RUN_SCAN;
    delete actual.小灯草;
    const result = await run();
    assert.equal(result.state.inventory.小灯草.status, "unknown");
    assert.equal(result.state.inventory.小灯草.count, null);
    assert.ok(!trace.some(([kind]) => kind === "route" || kind === "picker-new"));
    files.set(statePath, "{损坏账户");
    await assert.rejects(run(), /已保留原文件/);
    assert.equal(files.get(statePath), "{损坏账户");
});

test("未知差分不会生成净增或点位冷却，账户名称限制文件路径", async () => {
    const { run, host, actual, routeSpecs, trace } = createFixture();
    delete actual.小灯草;
    routeSpecs[nahida].qty = 2;
    host.settings.timeBudgetMinutes = "2";
    const result = await run();
    assert.ok(trace.some(([kind, path]) => kind === "route" && path === nahida));
    assert.ok(!Object.hasOwn(result.state.orderProgress["test-order"].completed, "小灯草"));
    assert.ok(!result.state.cooldowns.self.routes.some(row => row.routeId === nahida));
    const storage = createStorage(host.file);
    storage.openAccount("../另一个账户").save();
    assert.equal(sanitizeAccountName("../另一个账户").includes("/"), false);
});

test("三态路径结果和当天较早的本地截止时间", () => {
    assert.deepEqual(readRouteResult(undefined), { success: null, message: "" });
    assert.deepEqual(readRouteResult(false), { success: false, message: "" });
    assert.deepEqual(readRouteResult({ success: true, message: "到达" }), { success: true, message: "到达" });
    const start = new Date(2026, 11, 3, 12, 0).getTime();
    assert.equal(computeDeadline(start, { timeBudgetMinutes: 20, stopAtTime: "12:10" }), start + 600000);
    assert.equal(computeDeadline(start, { timeBudgetMinutes: 5, stopAtTime: "12:10" }), start + 300000);
    assert.equal(computeDeadline(start, { timeBudgetMinutes: 0, stopAtTime: "" }), Infinity);
});
