import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { listenConfigServer } from "../config-tool/server.mjs";

const scriptRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function createTempWorkspace() {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "teyvat-logistics-tool-"));
    fs.mkdirSync(path.join(tmp, "assets/data"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "vendor/BackpackScanner/assets/meta"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "pathing/特产/蒙德"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "local/orders"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "local/targets"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "local/accounts"), { recursive: true });

    for (const rel of [
        "settings.json",
        "assets/data/material-cd.json",
        "assets/data/material-alias.json",
        "assets/data/item-caps.json",
        "assets/data/default-weights.json",
        "assets/data/resource-groups.json",
        "assets/data/recipes.json",
        "vendor/BackpackScanner/assets/meta/catalog.json",
    ]) {
        fs.copyFileSync(path.join(scriptRoot, rel), path.join(tmp, rel));
    }

    fs.writeFileSync(path.join(tmp, "pathing/特产/蒙德/01-小灯草-3个.json"), JSON.stringify({
        info: { name: "01-小灯草-3个", map_name: "Teyvat" },
        positions: [
            { id: 1, type: "teleport", x: 10, y: 10, action: "" },
            { id: 2, type: "target", x: 15, y: 12, action: "nahida_collect" },
        ],
    }, null, 2));
    fs.writeFileSync(path.join(tmp, "pathing/特产/蒙德/02-甜甜花-5个.json"), JSON.stringify({
        info: { name: "02-甜甜花-5个", map_name: "Teyvat" },
        positions: [
            { id: 1, type: "teleport", x: 20, y: 20, action: "" },
            { id: 2, type: "path", x: 25, y: 24, action: "" },
        ],
    }, null, 2));

    fs.writeFileSync(path.join(tmp, "local/accounts/测试号.json"), JSON.stringify({
        version: 1,
        inventory: {
            禽肉: { count: 12, status: "known", observedAtMs: 1700000000000 },
            甜甜花: { count: 4, status: "known", observedAtMs: 1700000000000 },
        },
        orderProgress: {
            "ord-1": { completed: { 小灯草: 3 }, fingerprint: "fp", updatedAt: "2026-12-03T00:00:00.000Z" },
        },
        cooldowns: { self: { spatialNodes: [], routes: [] } },
        dailyQuota: { dayKey: "2026-12-03", used: { elite_monster: 10 } },
        routeLearning: {
            "pathing/特产/蒙德/01-小灯草-3个.json": {
                hash1: {
                    sampleCount: 3,
                    durationExecEwmaMs: 12000,
                    successRateEwma: 0.2,
                    routeYieldEwma: { 小灯草: 0 },
                    nodeYieldEwma: {},
                    consecutiveFailures: 3,
                    consecutiveZeroYields: 3,
                    isolatedUntilMs: Date.now() + 86400000,
                    isolationReason: "连续失败 3 次",
                },
            },
        },
        costs: { partySwitchEwmaMs: 7500 },
    }, null, 2));

    return tmp;
}

function rawRequest(port, { method = "GET", reqPath = "/", headers = {}, body = "" }) {
    return new Promise((resolve, reject) => {
        const req = http.request({ hostname: "127.0.0.1", port, path: reqPath, method, headers }, res => {
            const chunks = [];
            res.on("data", chunk => chunks.push(chunk));
            res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString("utf8") }));
        });
        req.on("error", reject);
        if (body) req.write(body);
        req.end();
    });
}

test("配置工具完整 HTTP API、配方预览、目录树继承、学习重置与安全防护", async () => {
    const tmp = createTempWorkspace();
    const { server, url } = await listenConfigServer({ root: tmp, port: 0, attempts: 1 });
    const port = server.address().port;

    try {
        // 1. 静态页面与 CSP
        const page = await fetch(url + "/");
        assert.equal(page.status, 200);
        assert.match(page.headers.get("content-security-policy") || "", /default-src 'self'/);
        assert.match(await page.text(), /提瓦特后勤司/);
        const appJs = await fetch(url + "/app.js");
        assert.equal(appJs.status, 200);
        assert.match(await appJs.text(), /routesPage/);

        // 2. bootstrap 返回完整目录与拼音字段
        const boot = await (await fetch(url + "/api/bootstrap")).json();
        assert.ok(boot.items.length > 1000);
        const sweetFlower = boot.items.find(i => i.name === "甜甜花");
        assert.ok(sweetFlower && sweetFlower.pinyin && sweetFlower.initials);
        assert.ok(boot.accounts.includes("测试号"));

        // 3. 长期目标 + 短期订单 CRUD 与配方展开预览（含最低保留线）
        const putTarget = await fetch(url + "/api/targets/常备", {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                name: "日常常备",
                groups: [{
                    name: "食材保底",
                    priority: 10,
                    minKeepRatio: 0.5,
                    items: [{ item: "禽肉", target: 20, minKeepCount: 10 }, { item: "甜甜花", target: 10 }],
                }],
            }),
        });
        assert.equal(putTarget.status, 200);

        const putOrder = await fetch(url + "/api/orders/今日单", {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                name: "今日采办",
                items: [{ item: "甜甜花酿鸡", quantity: 3, expandRecipe: true }],
            }),
        });
        assert.equal(putOrder.status, 200);
        const savedOrder = await putOrder.json();
        assert.ok(savedOrder.orderId);

        const previewRes = await fetch(url + "/api/orders/今日单/preview-expand", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ account: "测试号", targetFile: "常备" }),
        });
        assert.equal(previewRes.status, 200);
        const preview = await previewRes.json();
        // 3 份甜甜花酿鸡需 6 禽肉 + 6 甜甜花；禽肉库存 12 扣保底 10 剩 2 可用 → 缺 4 禽肉；甜甜花库存 4 扣保底 5 剩 0 可用 → 缺 6 甜甜花
        assert.equal(preview.shortTerm.find(r => r.item === "禽肉")?.need, 4);
        assert.equal(preview.shortTerm.find(r => r.item === "甜甜花")?.need, 6);

        // 4. 队伍配置 + 目录树指派继承 + 自动识别 nahida_collect 差分
        const putParties = await fetch(url + "/api/parties", {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                defaultParty: "日常队",
                retryAtStatue: true,
                parties: [{ name: "日常队", members: ["纳西妲", "夜兰"] }, { name: "特产队", members: ["纳西妲"] }],
            }),
        });
        assert.equal(putParties.status, 200);

        const putRules = await fetch(url + "/api/route-rules", {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                directories: { "pathing/特产/蒙德": { candidateParties: ["特产队", "日常队"] } },
                routes: { "pathing/特产/蒙德/02-甜甜花-5个.json": { disabled: true } },
            }),
        });
        assert.equal(putRules.status, 200);

        const tree = await (await fetch(url + "/api/pathing/tree")).json();
        assert.equal(tree.routes.length, 2);
        const lampRoute = tree.routes.find(r => r.routeId.includes("小灯草"));
        const flowerRoute = tree.routes.find(r => r.routeId.includes("甜甜花"));
        assert.deepEqual(lampRoute.candidateParties, ["特产队", "日常队"]);
        assert.equal(lampRoute.requiresInventoryDiff, true);
        assert.equal(flowerRoute.disabled, true);

        // 5. 权重、全局设置与同步 settings.json
        assert.equal((await fetch(url + "/api/weights", {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ 小灯草: 8.5 }),
        })).status, 200);

        const synced = await (await fetch(url + "/api/sync-settings", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: "{}",
        })).json();
        assert.ok(synced.find(s => s.name === "orderFile").options.includes("今日单"));
        assert.ok(synced.find(s => s.name === "targetFile").options.includes("常备"));

        const updatedSettings = await (await fetch(url + "/api/settings", {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ timeBudgetMinutes: "45", nodeMatchRadius: "5", orderFile: "今日单" }),
        })).json();
        assert.equal(updatedSettings.find(s => s.name === "timeBudgetMinutes").default, "45");

        // 6. 账户状态：解除隔离、重置学习、重置订单进度
        const rel = await (await fetch(url + "/api/accounts/测试号/reset-route", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ routeId: "pathing/特产/蒙德/01-小灯草-3个.json", contentHash: "hash1", action: "release" }),
        })).json();
        assert.equal(rel.routeLearning["pathing/特产/蒙德/01-小灯草-3个.json"].hash1.isolatedUntilMs, 0);

        const rst = await (await fetch(url + "/api/accounts/测试号/reset-route", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ routeId: "pathing/特产/蒙德/01-小灯草-3个.json", contentHash: "hash1", action: "reset" }),
        })).json();
        assert.equal(rst.routeLearning["pathing/特产/蒙德/01-小灯草-3个.json"], undefined);

        const rstOrd = await (await fetch(url + "/api/accounts/测试号/reset-order", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ orderId: "ord-1" }),
        })).json();
        assert.equal(rstOrd.orderProgress["ord-1"], undefined);

        // 7. 删除订单
        assert.equal((await fetch(url + "/api/orders/今日单", { method: "DELETE" })).status, 200);

        // 8. 安全边界：路径穿越、伪造 Host、跨源 Origin、非 JSON 写请求
        const trav1 = await rawRequest(port, { reqPath: "/api/orders/%2e%2e" });
        assert.equal(trav1.status, 400);
        const trav2 = await rawRequest(port, { reqPath: "/api/orders/..%2fsettings" });
        assert.equal(trav2.status, 400);
        const badHost = await rawRequest(port, { reqPath: "/api/bootstrap", headers: { Host: "evil.example:1234" } });
        assert.equal(badHost.status, 403);
        const badOrigin = await rawRequest(port, {
            reqPath: "/api/bootstrap",
            headers: { Host: `127.0.0.1:${port}`, Origin: "http://evil.example" },
        });
        assert.equal(badOrigin.status, 403);
        const badType = await rawRequest(port, {
            method: "PUT",
            reqPath: "/api/weights",
            headers: { Host: `127.0.0.1:${port}`, "Content-Type": "text/plain" },
            body: "{\"小灯草\":2}",
        });
        assert.equal(badType.status, 415);
    } finally {
        await new Promise(resolve => server.close(resolve));
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});
