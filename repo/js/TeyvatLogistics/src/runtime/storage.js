import { NO_ORDER, NO_TARGET, syncSettingsOptions } from "./settings-sync.js";

const stateFields = ["inventory", "orderProgress", "cooldowns", "dailyQuota", "routeLearning", "costs"];
const unsafeName = /[<>:"/\\|?*\u0000-\u001f\u007f]/;
const deviceName = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;

// 文件名只占一个 Windows 路径段；账户名清洗结果在宿主和工具中一致。
export function validConfigName(name) {
    return typeof name === "string" && name.length > 0 && name.length <= 80 && name === name.trim()
        && !name.endsWith(".") && !unsafeName.test(name) && !deviceName.test(name)
        && !["__proto__", "constructor", "prototype"].includes(name);
}

export function sanitizeAccountName(raw = "默认账户") {
    let name = String(raw).normalize("NFC").trim().replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, "_");
    name = name.slice(0, 79).replace(/[.\s]+$/, "");
    if (!name) return "默认账户";
    return validConfigName(name) ? name : "_" + name;
}

export function createEmptyState() {
    return { version: 1, inventory: {}, orderProgress: {}, cooldowns: {}, dailyQuota: {}, routeLearning: {}, costs: {} };
}

export function validateState(state) {
    if (state?.version !== 1 || stateFields.some(key => !state[key] || typeof state[key] !== "object" || Array.isArray(state[key]))) {
        throw Error("账户状态结构无效或版本不受支持");
    }
    return state;
}

// 文件读取返回空文本也视为失败。写入前检查原内容，避免用空账本覆盖损坏的档案。
export function createStorage(file) {
    function readJson(path, fallback) {
        if (!file.isExists(path) && fallback !== undefined) return fallback;
        const text = file.readTextSync(path);
        try { return JSON.parse(text.replace(/^\ufeff/, "")); }
        catch { throw Error("无法读取 JSON，已保留原文件：" + path); }
    }

    function writeJson(path, value, { onlyNew = false, expectedText } = {}) {
        if (file.isExists(path)) {
            if (onlyNew) return;
            readJson(path);
        }
        if (expectedText !== undefined && (file.isExists(path) ? file.readTextSync(path) : null) !== expectedText) {
            throw Error("文件已被其他操作更新，已保留磁盘版本：" + path);
        }
        const data = JSON.stringify(value, null, 2) + "\n";
        if (file.writeTextSync(path, data) === false || file.readTextSync(path) !== data) {
            throw Error("写入或读回核验失败：" + path);
        }
        return data;
    }

    function list(directory) {
        if (!file.isFolder(directory)) return [];
        return Array.from(file.readPathSync(directory), entry => {
            const relative = String(entry).replace(/\\/g, "/");
            return relative.includes("/") ? relative : `${directory}/${relative}`;
        }).filter(entry => entry.startsWith(directory + "/") && !entry.split("/").some(part => part === "." || part === ".."));
    }

    function listNames(directory) {
        return list(directory).filter(path => !file.isFolder(path) && /\.json$/i.test(path))
            .map(path => path.slice(directory.length + 1, -5)).filter(validConfigName);
    }

    function listRoutes() {
        const found = [], pending = ["pathing"], visited = new Set();
        while (pending.length) {
            const directory = pending.pop();
            if (visited.has(directory)) continue;
            visited.add(directory);
            for (const path of list(directory)) {
                if (file.isFolder(path)) pending.push(path);
                else if (/\.json$/i.test(path)) found.push({ relPath: path, text: file.readTextSync(path) });
            }
        }
        return found;
    }

    function loadPlan(directory, name, none) {
        if (name === none) return null;
        if (!validConfigName(name)) throw Error("无效方案名称：" + name);
        const plan = readJson(`${directory}/${name}.json`);
        if (plan?.version !== 1 || (none === NO_ORDER
            ? typeof plan.orderId !== "string" || !plan.orderId.trim() || !Array.isArray(plan.items)
            : !Array.isArray(plan.groups))) throw Error("方案格式不正确：" + name);
        return plan;
    }

    return {
        readJson, listRoutes,
        initialize() {
            for (const dir of ["local", "local/orders", "local/targets", "local/accounts"]) {
                if (!file.isFolder(dir) && file.createDirectory(dir) === false) throw Error("无法创建目录：" + dir);
            }
            const updatedAt = new Date(0).toISOString();
            writeJson("local/orders/default.json", { version: 1, orderId: "default", name: "默认订单", updatedAt, items: [] }, { onlyNew: true });
            writeJson("local/targets/default.json", { version: 1, name: "默认目标", updatedAt, groups: [] }, { onlyNew: true });
        },
        readOrder: name => loadPlan("local/orders", name, NO_ORDER),
        readTargets: name => loadPlan("local/targets", name, NO_TARGET),
        syncSettings() {
            const original = readJson("settings.json");
            const updated = syncSettingsOptions(original, listNames("local/orders"), listNames("local/targets"));
            if (JSON.stringify(original) !== JSON.stringify(updated)) writeJson("settings.json", updated);
            return updated;
        },
        openAccount(name) {
            const path = `local/accounts/${sanitizeAccountName(name)}.json`;
            let text = file.isExists(path) ? file.readTextSync(path) : null;
            const state = validateState(readJson(path, createEmptyState()));
            return { state, save() { text = writeJson(path, state, { expectedText: text }); } };
        },
    };
}
