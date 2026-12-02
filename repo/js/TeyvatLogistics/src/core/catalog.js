const HOUR_MS = 3600000;

// 用规范键匹配排版差异，同时保留背包识别器所用的原始名称。
function nameKey(raw) {
    return String(raw ?? "").normalize("NFKC").replace(/\s+/gu, "")
        .replace(/^(?:[「『“‘"'](.+)[」』”’"']|\((.+)\))$/u, (_, quoted, bracketed) => quoted ?? bracketed);
}

function positive(value) {
    return Number.isFinite(value) && value > 0;
}

export function parseCooldownRule(value) {
    if (value && typeof value === "object") {
        if (value.type === "rolling" && positive(value.ms)) return { type: "rolling", ms: value.ms };
        if (value.type === "daily_reset" && [0, 4].includes(value.hour) && Number.isInteger(value.count) && value.count > 0) {
            return { type: "daily_reset", hour: value.hour, count: value.count };
        }
        if (value.type === "relogin") return { type: "relogin" };
    }
    const text = nameKey(value);
    const rolling = /^(\d+(?:\.\d+)?)(小时|h|天|日)(?:后)?(?:刷新)?$/iu.exec(text);
    if (rolling && Number(rolling[1]) > 0) {
        return { type: "rolling", ms: Number(rolling[1]) * HOUR_MS * (/^[天日]$/u.test(rolling[2]) ? 24 : 1) };
    }
    const daily = /^(?:(\d+)次)?([04])点刷新$/u.exec(text);
    if (daily && Number(daily[1] ?? 1) > 0) {
        return { type: "daily_reset", hour: Number(daily[2]), count: Number(daily[1] ?? 1) };
    }
    if (/重登|重新登录/u.test(text)) return { type: "relogin" };
    return { type: "unknown" };
}

function classesOf(classes, canonical) {
    const indexed = new Map();
    for (const [category, names] of Object.entries(classes ?? {})) {
        for (const name of names) indexed.set(canonical(name), category);
    }
    return indexed;
}

// 合并背包页签、原始刷新表和独立规则，业务层统一使用规范物品名。
export function createCatalog({ materialCd = {}, materialAlias = {}, itemCaps = {}, defaultWeights = {},
    resourceGroups = {}, recipes = {}, backpackCatalog = {}, customRecipes = {} } = {}) {
    const displayNames = new Map();
    const aliases = new Map();
    const conversions = new Map();
    const tabs = new Map();
    const cooldowns = new Map();
    const cooldownClasses = new Map();
    const groups = new Map();
    const groupRuleItems = new Map();

    for (const [name, variants] of Object.entries(materialAlias.名称归一 ?? {})) {
        displayNames.set(nameKey(name), name);
        for (const alias of variants) aliases.set(nameKey(alias), name);
    }
    function canonicalItemName(raw) {
        const key = nameKey(raw);
        return aliases.get(key) ?? displayNames.get(key) ?? key;
    }
    function registerName(name) {
        const key = nameKey(name);
        if (key && !displayNames.has(key)) displayNames.set(key, aliases.get(key) ?? name);
        return canonicalItemName(name);
    }
    for (const [category, entries] of Object.entries(materialCd)) {
        if (!entries || typeof entries !== "object") continue;
        for (const [raw, rule] of Object.entries(entries)) {
            const name = registerName(raw);
            cooldowns.set(name, parseCooldownRule(rule));
            cooldownClasses.set(name, category);
        }
    }
    for (const [tab, { items = [] }] of Object.entries(backpackCatalog.tabs ?? {})) {
        for (const { name: scannerName } of items) {
            const name = registerName(scannerName);
            if (name && !tabs.has(name)) tabs.set(name, { tab, scannerName });
        }
    }
    for (const name of ["摩拉", "原石"]) {
        registerName(name);
        tabs.set(name, { tab: "贵重道具", scannerName: name });
    }
    for (const [name, sources] of Object.entries(materialAlias.换算 ?? {})) {
        const canonicalName = registerName(name);
        for (const [source, multiplier] of Object.entries(sources)) {
            if (positive(multiplier)) conversions.set(nameKey(source), { canonicalName, multiplier });
        }
    }
    for (const [group, names] of Object.entries(resourceGroups.groups ?? {})) {
        for (const raw of names) {
            const name = registerName(raw);
            groups.set(name, group);
            if (cooldowns.has(name) && !groupRuleItems.has(group)) groupRuleItems.set(group, name);
        }
    }
    const itemClasses = classesOf(itemCaps.itemClasses, registerName);
    const weightClasses = classesOf(defaultWeights.itemClasses, registerName);
    const capOverrides = new Map(Object.entries(itemCaps.overrides ?? {}).map(([name, cap]) => [registerName(name), cap]));
    const defaultOverrides = new Map(Object.entries(defaultWeights.overrides ?? {}).map(([name, weight]) => [registerName(name), weight]));

    // 每个品质拥有自己的物品条目和上限。可直接食用的采集物仍按采集物处理。
    function getItemCap(raw) {
        const item = canonicalItemName(raw);
        const override = capOverrides.get(item);
        if (override === null) return Infinity;
        if (positive(override)) return override;
        const category = itemClasses.get(item) ?? (cooldowns.has(item) || groups.has(item) ? "采集物" : tabs.get(item)?.tab);
        return itemCaps.defaults?.[category] ?? itemCaps.defaults?.材料 ?? 9999;
    }
    function getCooldownRule(raw) {
        const item = canonicalItemName(raw);
        const exact = cooldowns.get(item);
        if (exact && exact.type !== "unknown") return exact;
        const grouped = cooldowns.get(groupRuleItems.get(groups.get(item)));
        if (grouped && grouped.type !== "unknown") return grouped;
        return parseCooldownRule(defaultWeights.fallbackCooldowns?.[weightClasses.get(item)]);
    }
    function getItemWeight(raw, userOverrides = {}) {
        const item = canonicalItemName(raw);
        const customWeight = Object.prototype.hasOwnProperty.call(userOverrides, item) ? userOverrides[item] : undefined;
        if (positive(customWeight)) return customWeight;
        const defaultWeight = defaultOverrides.get(item);
        if (positive(defaultWeight)) return defaultWeight;
        const rule = getCooldownRule(item);
        const resetDays = rule.type === "daily_reset" && rule.hour === 0 ? rule.count : 0;
        const timeClass = itemClasses.get(item) === "矿石" ? { 2: "2日矿石", 3: "3日矿石" }[resetDays] : undefined;
        const category = weightClasses.get(item) ?? timeClass ?? cooldownClasses.get(item);
        const weight = defaultWeights.categories?.[category];
        return positive(weight) ? weight : positive(defaultWeights.fallback) ? defaultWeights.fallback : 1;
    }
    function resolvePickup(event) {
        const { name, itemName, logName, qty, isSeed, qtyUncertain } = event;
        const rawQty = Math.max(1, Math.trunc(Number(qty) || 1));
        const rawName = name || itemName || logName;
        const uncertain = qtyUncertain === true;
        if (isSeed === true) {
            return { kind: "seed", canonicalName: canonicalItemName(rawName), multiplier: 1, effectiveQty: 0,
                rawQty, qtyUncertain: uncertain, logName: logName || rawName };
        }
        const conversion = conversions.get(nameKey(name)) ?? conversions.get(nameKey(itemName));
        const canonicalName = conversion?.canonicalName ?? canonicalItemName(itemName || rawName);
        const multiplier = conversion?.multiplier ?? 1;
        return { kind: "item", canonicalName, multiplier, effectiveQty: rawQty * multiplier, rawQty, qtyUncertain: uncertain };
    }

    // 同一产物的自定义配方可覆盖内置配方。多批次产量和原料数量由需求层统一处理。
    const mergedRecipes = new Map();
    for (const table of [recipes.recipes ?? recipes, customRecipes.recipes ?? customRecipes]) {
        for (const [product, recipe] of Object.entries(table)) {
            if (!recipe || !Number.isSafeInteger(recipe.outputQty) || recipe.outputQty < 1 || !Array.isArray(recipe.ingredients)) continue;
            const ingredients = recipe.ingredients.filter(entry => entry && typeof entry.item === "string"
                && Number.isSafeInteger(entry.quantity) && entry.quantity > 0);
            if (ingredients.length !== recipe.ingredients.length || ingredients.length === 0) continue;
            mergedRecipes.set(registerName(product), {
                type: recipe.type ?? "craft", outputQty: recipe.outputQty,
                ingredients: ingredients.map(({ item, quantity }) => ({ item: registerName(item), quantity })),
            });
        }
    }

    const itemAliases = new Map(aliases);
    for (const [alias, { canonicalName }] of conversions) itemAliases.set(alias, canonicalName);
    const items = Array.from(new Set(displayNames.values()), name => ({
        name, tab: tabs.get(name)?.tab ?? null, scannerName: tabs.get(name)?.scannerName ?? name,
        cooldown: getCooldownRule(name), cap: getItemCap(name), weight: getItemWeight(name),
    }));
    return {
        items, itemAliases: Object.fromEntries(itemAliases), recipes: Object.fromEntries(mergedRecipes),
        quotaCaps: { ...itemCaps.dailyQuotas }, defaultWeights, canonicalItemName, resolvePickup, getItemCap,
        getCooldownRule, getItemWeight,
        getResourceGroup: raw => groups.get(canonicalItemName(raw)) ?? `item:${canonicalItemName(raw)}`,
        getScannerName: raw => tabs.get(canonicalItemName(raw))?.scannerName ?? canonicalItemName(raw),
    };
}
