function sameName(item) {
    return item;
}

function own(object, key) {
    return object && Object.prototype.hasOwnProperty.call(object, key) ? object[key] : undefined;
}

function count(value) {
    return Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
}

function priority(value) {
    return Number.isFinite(value) ? value : 0;
}

// 背包预测值可用于当前规划，未知项始终保留 null。
export function getInventoryCount(entry) {
    return (entry?.status === "known" || entry?.status === "projected") && Number.isFinite(entry.count) && entry.count >= 0
        ? Math.trunc(entry.count) : null;
}

export function orderFingerprint(order, canonicalItemName = sameName) {
    if (!order) return null;
    const body = JSON.stringify([order.orderId, (order.items ?? []).map(row => [
        canonicalItemName(row.item), count(row.quantity), row.weight ?? null, priority(row.priority), row.expandRecipe === true,
    ])]);
    let hash = 2166136261;
    for (let i = 0; i < body.length; i++) hash = Math.imul(hash ^ body.charCodeAt(i), 16777619);
    return (hash >>> 0).toString(16).padStart(8, "0");
}

export function getOrderCompleted(order, orderProgress = {}) {
    return own(orderProgress, order?.orderId)?.completed ?? {};
}

function orderRows(order, orderProgress, canonical) {
    const completed = new Map();
    for (const [raw, quantity] of Object.entries(getOrderCompleted(order, orderProgress))) {
        const item = canonical(raw);
        completed.set(item, (completed.get(item) ?? 0) + count(quantity));
    }
    const rows = [];
    for (const row of order?.items ?? []) {
        const item = canonical(row.item);
        const quantity = count(row.quantity);
        if (!item || !quantity) continue;
        const previous = completed.get(item) ?? 0;
        const fulfilled = Math.min(quantity, previous);
        completed.set(item, previous - fulfilled);
        rows.push({ ...row, item, quantity, fulfilled, remaining: quantity - fulfilled });
    }
    return rows;
}

function targetRows(targets, canonical) {
    const rows = [];
    const floors = new Map();
    for (const group of targets?.groups ?? []) {
        const ratio = Number.isFinite(group.minKeepRatio) ? Math.max(0, group.minKeepRatio) : 0;
        for (const row of group.items ?? []) {
            const item = canonical(row.item);
            if (!item) continue;
            const target = count(row.target);
            const safetyFloor = Math.max(count(row.minKeepCount), Math.ceil(target * ratio));
            floors.set(item, Math.max(safetyFloor, floors.get(item) ?? 0));
            rows.push({ ...row, item, target, safetyFloor, groupId: group.id, groupName: group.name, priority: priority(group.priority) });
        }
    }
    return { rows, floors };
}

function shouldExpand(item, forced, recipes, hasDirectRoute) {
    return own(recipes, item) && (forced === true || !hasDirectRoute(item));
}

function reserve(stock, item, quantity, readCount, floors) {
    const available = stock.get(item) ?? Math.max(0, (readCount(item) ?? 0) - (floors.get(item) ?? 0));
    const usable = Math.min(available, quantity);
    stock.set(item, available - usable);
    return quantity - usable;
}

function capacity(catalog, item, current) {
    return current === null ? Infinity : Math.max(0, catalog.getItemCap(item) - current);
}

// 短期订单只扣本单净交付量。长期缺口来自同一份库存，配方共用保底线以上的存量。
export function buildDemand({ order, targets, inventory = {}, orderProgress = {}, catalog, hasDirectRoute = () => false, userOverrides = {} }) {
    const { canonicalItemName: canonical, recipes } = catalog;
    const { rows: goals, floors } = targetRows(targets, canonical);
    const shortTerm = [];
    const longTerm = [];
    const truncations = [];
    const problems = [];
    const recipePlans = [];
    const needsScan = new Set();
    const requested = new Map();
    let usableStock = new Map();

    function readCount(item) {
        const current = getInventoryCount(own(inventory, item));
        if (current === null) needsScan.add(item);
        return current;
    }
    function truncate(item, amount, current, source, forItem) {
        const allowed = Math.max(0, Math.min(amount, capacity(catalog, item, current) - (requested.get(item) ?? 0)));
        if (allowed < amount) truncations.push({ item, requested: amount, allowed, source, forItem,
            reason: `${item} 背包上限 ${catalog.getItemCap(item)}，库存 ${current}，本项可新增 ${allowed}/${amount}` });
        return allowed;
    }
    function addShort(item, need, row, source, forItem) {
        if (!need) return;
        requested.set(item, (requested.get(item) ?? 0) + need);
        shortTerm.push({ item, need, quantity: need, source, forItem, priority: priority(row.priority),
            weight: Number.isFinite(row.weight) && row.weight > 0 ? row.weight : catalog.getItemWeight(item, userOverrides) });
    }

    function expandOrder(row, need) {
        // 环形配方整条分支回滚，避免给后续订单留下无效的库存承诺。
        const trialStock = new Map(usableStock);
        const shortages = new Map();
        const plans = [];
        const visiting = new Set();
        function expand(item, required) {
            if (visiting.has(item)) {
                problems.push(`配方存在循环：${[...visiting, item].join(" → ")}`);
                return false;
            }
            const recipe = own(recipes, item);
            const batches = Math.ceil(required / recipe.outputQty);
            visiting.add(item);
            for (const ingredient of recipe.ingredients) {
                const name = ingredient.item;
                const missing = reserve(trialStock, name, ingredient.quantity * batches, readCount, floors);
                if (!missing) continue;
                if (visiting.has(name) || shouldExpand(name, false, recipes, hasDirectRoute)) {
                    if (!expand(name, missing)) return false;
                } else {
                    shortages.set(name, (shortages.get(name) ?? 0) + missing);
                }
            }
            visiting.delete(item);
            // 多产出的批次余量可供同轮后续配方使用。
            const surplus = batches * recipe.outputQty - required;
            if (surplus > 0) {
                const available = trialStock.get(item) ?? Math.max(0, (readCount(item) ?? 0) - (floors.get(item) ?? 0));
                trialStock.set(item, available + surplus);
            }
            plans.push({ item, forItem: row.item, required, batches, outputQty: batches * recipe.outputQty });
            return true;
        }

        if (!expand(row.item, need)) return;
        usableStock = trialStock;
        requested.set(row.item, (requested.get(row.item) ?? 0) + need);
        recipePlans.push(...plans);
        for (const [item, missing] of shortages) {
            const allowed = truncate(item, missing, readCount(item), "recipe-expanded", row.item);
            addShort(item, allowed, row, "recipe-expanded", row.item);
        }
    }

    for (const row of orderRows(order, orderProgress, canonical)) {
        if (!row.remaining) continue;
        const allowed = truncate(row.item, row.remaining, readCount(row.item), "order");
        if (!allowed) continue;
        if (shouldExpand(row.item, row.expandRecipe, recipes, hasDirectRoute)) expandOrder(row, allowed);
        else addShort(row.item, allowed, row, "order");
    }

    for (const row of goals) {
        const current = readCount(row.item);
        const cap = catalog.getItemCap(row.item);
        const effectiveTarget = Math.min(row.target, cap);
        if (effectiveTarget < row.target) truncations.push({ item: row.item, requested: row.target, allowed: effectiveTarget,
            source: "target", reason: `${row.item} 维持目标由 ${row.target} 按背包上限截断到 ${cap}` });
        const need = current === null ? 0 : Math.max(0, effectiveTarget - current);
        if (need > 0) longTerm.push({ ...row, need, quantity: need, source: "target",
            weight: Number.isFinite(row.weight) && row.weight > 0 ? row.weight : catalog.getItemWeight(row.item, userOverrides) });
    }

    return { shortTerm, longTerm, safetyFloors: Object.fromEntries(floors), truncations, problems, needsScan: [...needsScan], recipePlans };
}

// 只校准选中方案及必要的上游物品。已履约、足够新鲜或没有展开需求的条目可跳过。
export function computeInitialScanItems(order, targets, inventory, recipes, staleAfterMs, nowMs, canonical = sameName,
    hasDirectRoute = () => false, orderProgress = {}) {
    const scan = new Set();
    const { rows: goals, floors } = targetRows(targets, canonical);
    const stock = new Map();
    const visiting = new Set();

    function readFresh(item) {
        const entry = own(inventory, item);
        const value = getInventoryCount(entry);
        if (value === null || !Number.isFinite(entry.observedAtMs) || nowMs - entry.observedAtMs > staleAfterMs) {
            scan.add(item);
            return null;
        }
        return value;
    }
    function visit(item, quantity) {
        if (visiting.has(item)) return;
        visiting.add(item);
        const recipe = own(recipes, item);
        const batches = Math.ceil(quantity / recipe.outputQty);
        for (const { item: ingredient, quantity: amount } of recipe.ingredients) {
            const missing = reserve(stock, ingredient, batches * amount, readFresh, floors);
            if (missing > 0 && shouldExpand(ingredient, false, recipes, hasDirectRoute)) visit(ingredient, missing);
        }
        visiting.delete(item);
    }

    for (const row of orderRows(order, orderProgress, canonical)) {
        if (!row.remaining) continue;
        readFresh(row.item);
        if (shouldExpand(row.item, row.expandRecipe, recipes, hasDirectRoute)) visit(row.item, row.remaining);
    }
    for (const row of goals) readFresh(row.item);
    return [...scan];
}
