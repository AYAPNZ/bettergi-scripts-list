// 路线索引只消费调用方读取的文本，BGI 和配置工具使用相同解析逻辑。
export function normalizeRouteKey(value) {
    const parts = String(value ?? "").replace(/\\/g, "/").split("/").filter(Boolean);
    if (parts.some(part => part === "." || part === ".." || /[:\x00-\x1f]/.test(part))) return null;
    if (parts[0]?.toLowerCase() === "pathing") parts.shift();
    return ["pathing", ...parts].join("/");
}

function ruleMap(rules) {
    return new Map(Object.entries(rules || {}).flatMap(([key, rule]) => {
        const path = normalizeRouteKey(key);
        return path && rule && typeof rule === "object" ? [[path, rule]] : [];
    }));
}

function inheritedRule(relPath, directories, routes) {
    const segments = relPath.split("/");
    const combined = {};
    for (let depth = 1; depth < segments.length; depth++) {
        Object.assign(combined, directories.get(segments.slice(0, depth).join("/")));
    }
    return Object.assign(combined, routes.get(relPath));
}

// 对对象键排序以忽略格式变化，坐标、动作参数和节点顺序参与版本指纹。
function stableJson(value) {
    if (Array.isArray(value)) return "[" + value.map(stableJson).join(",") + "]";
    if (value === null || typeof value !== "object") return JSON.stringify(value);
    return "{" + Object.keys(value).sort().map(key =>
        JSON.stringify(key) + ":" + stableJson(value[key])).join(",") + "}";
}

function hashRoute(mapName, positions) {
    const value = stableJson([mapName, positions]);
    let hash1 = 2166136261;
    let hash2 = 5381;
    for (let index = 0; index < value.length; index++) {
        const code = value.charCodeAt(index);
        hash1 = Math.imul(hash1 ^ code, 16777619);
        hash2 = Math.imul(hash2, 33) ^ code;
    }
    return [hash1, hash2].map(hash => (hash >>> 0).toString(16).padStart(8, "0")).join("");
}

function finiteCoordinate(value) {
    return (typeof value === "number" || (typeof value === "string" && value.trim() !== "")) &&
        Number.isFinite(Number(value));
}

function parseWaypoints(positions) {
    const usedIds = new Set();
    return positions.map((raw, index) => {
        if (!raw || !finiteCoordinate(raw.x) || !finiteCoordinate(raw.y)) {
            throw new Error(`第 ${index + 1} 个路线点坐标无效`);
        }
        const action = String(raw.action ?? "").trim().toLowerCase();
        const type = String(raw.type ?? "path").trim().toLowerCase();
        let id = typeof raw.id === "string" || typeof raw.id === "number" ? raw.id : index + 1;
        while (usedIds.has(String(id))) id = `${id}:${index + 1}`;
        usedIds.add(String(id));
        return {
            id, x: Number(raw.x), y: Number(raw.y), action, type,
            action_params: raw.action_params ?? "",
            move_mode: raw.move_mode ?? "walk",
        };
    });
}

function isTeleport(point) {
    return point.type === "teleport" || point.action === "teleport";
}

function needsInventoryDiff(point) {
    const params = typeof point.action_params === "string"
        ? point.action_params : JSON.stringify(point.action_params);
    return point.action === "nahida_collect" || point.action === "linnea_mining" ||
        /纳西妲|keypress\s*\(\s*f\s*\)/i.test(params);
}

function estimateDuration(points) {
    let durationMs = 3500;
    let previous = null;
    for (const point of points) {
        if (isTeleport(point)) {
            durationMs += 9000;
        } else {
            if (previous) {
                durationMs += 1000 * Math.hypot(point.x - previous.x, point.y - previous.y) / 6;
            }
            durationMs += point.action ? 2200 : point.type === "target" ? 900 : 180;
        }
        previous = point;
    }
    return Math.ceil(durationMs / 1000) * 1000;
}

function normalizeLabel(value) {
    return String(value).normalize("NFKC").toLowerCase().replace(/[\s「」『』]/g, "");
}

function searchableLabels(catalog) {
    const labels = new Map();
    for (const entry of catalog.items || []) {
        const name = typeof entry === "string" ? entry : entry.name;
        if (name) labels.set(normalizeLabel(name), catalog.canonicalItemName(name));
    }
    for (const [name, item] of Object.entries(catalog.itemAliases || {})) {
        labels.set(normalizeLabel(name), item);
    }
    return [...labels].filter(([label, item]) => label && item)
        .sort(([a], [b]) => b.length - a.length);
}

function findLabels(title, labels) {
    const exact = title.split(/[@\[(_]/, 1)[0].replace(/-$/g, "");
    const occupied = [];
    const matches = [];
    for (const [label, item] of labels) {
        const start = title.indexOf(label);
        if (start < 0) continue;
        const end = start + label.length;
        const hasBoundary = (start === 0 || /[+&、,/_\-[\d]/.test(title[start - 1])) &&
            (end === title.length || /[+&、,/_\-\]\d×x]/.test(title[end]));
        if (label.length < 2 && exact !== label && !hasBoundary) continue;
        if (occupied.some(match => match.start < end && start < match.end)) continue;
        occupied.push({ start, end });
        matches.push({ item, start, end });
    }
    return matches.sort((left, right) => left.start - right.start);
}

function positiveQuantity(raw) {
    const quantity = Number(raw);
    return Number.isFinite(quantity) && quantity > 0 ? quantity : 0;
}

function declaredQuantity(title, match, allowFallback) {
    if (match) {
        const left = title.slice(0, match.start);
        const right = title.slice(match.end);
        const direct = /^[\-_]*[×x*]?(\d+)(?!\d)(?![×x*\-]\d)/.exec(right) ||
            /(?:^|[^0-9])(\d+)$/.exec(left);
        if (direct) return positiveQuantity(direct[1]);
    }
    if (!allowFallback) return 0;
    const comparable = title.replace(/\([^)]*\)|\[[^\]]*\]/g, "");
    const total = /(?:^|[^\d])(\d+)(?:个|件|只|朵|份|条|棵|颗|肉)/.exec(comparable);
    if (total) return positiveQuantity(total[1]);
    const product = /(?:^|[^\d])(\d+)[×x*](\d+)/.exec(comparable);
    if (product) return positiveQuantity(Number(product[1]) * Number(product[2]));
    return positiveQuantity(/[×x*](\d+)/.exec(comparable)?.[1]);
}

function inferYields(relPath, title, waypoints, labels, catalog) {
    const segments = relPath.split("/");
    const fileName = normalizeLabel(segments.pop().replace(/\.json$/i, ""));
    const infoName = normalizeLabel(title);
    const fromFile = findLabels(fileName, labels);
    const fromInfo = infoName === fileName ? [] : findLabels(infoName, labels);
    const fromDirectory = segments.slice(1).reverse()
        .map(segment => findLabels(normalizeLabel(segment), labels)).find(matches => matches.length) || [];
    const candidates = new Map();
    // 数量先从文件名取，再看路线名。近端目录用于补充泛称文件的物品类型。
    const heuristicCount = Math.min(30, Math.max(1, waypoints.filter(point => point.type === "target").length ||
        Math.ceil(waypoints.length / 4)));
    for (const [text, matches] of [[fileName, fromFile], [infoName, fromInfo]]) {
        for (const match of matches) {
            const quantity = declaredQuantity(text, match, matches.length === 1);
            candidates.set(match.item, candidates.get(match.item) || quantity);
        }
    }
    if (candidates.size === 0) {
        const match = /\d+肉/.test(fileName) && fromDirectory.length === 0
            ? [{ item: catalog.canonicalItemName("兽肉") }] : fromDirectory;
        for (const { item } of match) {
            candidates.set(item, declaredQuantity(fileName, null, match.length === 1));
        }
    }
    return Object.fromEntries([...candidates].map(([item, quantity]) => [item, quantity || heuristicCount]));
}

function normalizeYields(data, catalog) {
    if (data == null || typeof data !== "object" || Array.isArray(data)) return null;
    const result = new Map();
    for (const [name, raw] of Object.entries(data)) {
        const item = catalog.canonicalItemName(name);
        const quantity = positiveQuantity(raw);
        if (item && quantity > 0) result.set(item, (result.get(item) || 0) + quantity);
    }
    return Object.fromEntries(result);
}

export function getPriorYields(route) {
    return route.declaredYields || route.priorYields || {};
}

// 差分路线没有可定位的拾取事件时，只选动作或目标节点。全由路径点组成时才回落。
export function getFallbackWaypoints(route, radius = 4) {
    const waypoints = (route.waypoints || []).filter(point => !isTeleport(point));
    const targets = waypoints.filter(point => point.action || point.type === "target");
    const unique = [];
    for (const point of targets.length > 0 ? targets : waypoints) {
        if (!unique.some(other => Math.max(Math.abs(other.x - point.x), Math.abs(other.y - point.y)) <= radius)) {
            unique.push(point);
        }
    }
    return unique;
}

export function buildRouteIndex({ files, catalog, parties = {}, routeRules = {} }) {
    const labels = searchableLabels(catalog);
    const directories = ruleMap(routeRules.directories);
    const exact = ruleMap(routeRules.routes);
    const routes = [];
    const problems = [];
    const seen = new Set();
    for (const file of files) {
        const relPath = normalizeRouteKey(file.relPath);
        if (!relPath || !relPath.toLowerCase().endsWith(".json")) continue;
        if (seen.has(relPath)) continue;
        seen.add(relPath);
        try {
            const data = JSON.parse(String(file.text).replace(/^\uFEFF/, ""));
            if (!Array.isArray(data?.positions) || !data.positions.length) {
                throw new Error("缺少路线位置数组");
            }
            const mapName = String(data.info?.map_name || data.map_name || "").trim() || "Teyvat";
            const title = String(data.info?.name || relPath.split("/").pop().replace(/\.json$/i, ""));
            const points = parseWaypoints(data.positions);
            const waypoints = points.filter(point => !isTeleport(point));
            const autoRequiresInventoryDiff = waypoints.some(needsInventoryDiff);
            const rule = inheritedRule(relPath, directories, exact);
            const choices = Array.isArray(rule.candidateParties) ? rule.candidateParties : [parties.defaultParty];
            const candidateParties = [...new Set(choices.filter(name => typeof name === "string")
                .map(name => name.trim()).filter(Boolean))];
            routes.push({
                routeId: relPath, relPath, title, mapName, waypoints, candidateParties,
                contentHash: hashRoute(mapName, data.positions),
                disabled: rule.disabled === true,
                autoRequiresInventoryDiff,
                requiresInventoryDiff: typeof rule.requiresInventoryDiff === "boolean"
                    ? rule.requiresInventoryDiff : autoRequiresInventoryDiff,
                declaredYields: normalizeYields(rule.declaredYields, catalog),
                priorYields: inferYields(relPath, title, waypoints, labels, catalog),
                quotaTag: typeof rule.quotaTag === "string" ? rule.quotaTag.trim() : "",
                quotaCost: positiveQuantity(rule.quotaCost) || null,
                providerType: rule.providerType || "pathing-collect",
                estimatedDurationMs: estimateDuration(points),
            });
        } catch (error) {
            problems.push({ relPath, message: error.message });
        }
    }
    return { routes: routes.sort((left, right) => left.relPath.localeCompare(right.relPath)), problems };
}
