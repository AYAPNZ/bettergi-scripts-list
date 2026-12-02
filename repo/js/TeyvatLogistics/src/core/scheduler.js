import { getRemainingQuota, isRouteReady, isSpatialNodeReady } from "./cooldown.js";
import { getCosts, getRouteLearning } from "./learning.js";
import { phaseOneProviders } from "./providers.js";
import { getFallbackWaypoints, getPriorYields } from "./route-index.js";

function positive(value) {
    return Number.isFinite(value) && value > 0 ? value : 0;
}

function numberOr(value, fallback) {
    return Number.isFinite(value) ? value : fallback;
}

// 有节点学习时精确求和。其余物品采用关键节点就绪比例，赶路收益单独保留。
export function estimateReadyYields(route, learning, state, catalog, nowMs, radius, worldScope = "self") {
    const prior = getPriorYields(route);
    const learned = learning?.routeYieldEwma || {};
    const nodes = Object.values(learning?.nodeYieldEwma || {});
    const fallback = getFallbackWaypoints(route, radius);
    const expected = new Map();
    const blockedYieldItems = [];
    for (const item of new Set([...Object.keys(prior), ...Object.keys(learned)])) {
        // 留出重复验证零产出的机会，由隔离计数决定何时暂停路线。
        const fullYield = positive(learned[item]) || positive(prior[item]);
        if (!fullYield) continue;
        const resourceGroup = catalog.getResourceGroup(item);
        if (!isRouteReady(state, { worldScope, routeId: route.routeId, resourceGroup }, nowMs)) {
            blockedYieldItems.push(item);
            continue;
        }
        const isReady = node => isSpatialNodeReady(state, {
            worldScope, mapName: node.mapName || route.mapName, x: node.x, y: node.y, resourceGroup,
        }, nowMs, radius);
        const producers = nodes.filter(node => positive(node.yields?.[item]));
        let totalNodeYield = 0;
        let readyNodeYield = 0;
        for (const node of producers) {
            const amount = node.yields[item];
            totalNodeYield += amount;
            if (isReady(node)) readyNodeYield += amount;
        }
        // 赶路拾取只贡献整路期望，不承担或引用节点冷却。
        const incidental = Math.min(fullYield, positive(learning?.incidentalYieldEwma?.[item]));
        const unlocalized = producers.length ? 0 : Math.max(0, fullYield - incidental);
        const readyRatio = unlocalized && fallback.length ? fallback.filter(isReady).length / fallback.length : 1;
        const amount = readyNodeYield + incidental + unlocalized * readyRatio;
        if (readyNodeYield < totalNodeYield || readyRatio < 1) blockedYieldItems.push(item);
        if (amount > 0) expected.set(item, amount);
    }
    return { expectedYields: Object.fromEntries(expected), blockedYieldItems };
}

function budgetEstimate(route, provider, learning, options) {
    const { state, currentParty, availableParties, remainingMs, resolveItemTab, catalog } = options;
    const choices = (route.candidateParties || []).filter(party => !availableParties || availableParties.has(party));
    const party = choices.includes(currentParty) ? currentParty : choices[0];
    if (!party) return null;
    const costs = getCosts(state);
    const plan = provider.describe(route);
    const execMs = positive(learning?.durationExecEwmaMs) || plan.estimatedDurationMs;
    const switchMs = party === currentParty ? 0 : costs.partySwitchEwmaMs;
    let scanMs = 0;
    if (plan.scanCount > 0) {
        const items = new Set([...Object.keys(getPriorYields(route)), ...Object.keys(learning?.routeYieldEwma || {})]);
        const tabs = new Set([...items].map(item => resolveItemTab(item)).filter(Boolean));
        const tabCount = Math.max(tabs.size, items.size ? 1 : 0);
        scanMs = plan.scanCount * (costs.bagScanBaseEwmaMs + costs.bagScanPerTabEwmaMs * tabCount);
    }
    const totalMs = execMs + switchMs + scanMs;
    if (totalMs > remainingMs) return null;
    return { party, execMs, switchMs, scanMs, totalMs };
}

function candidateFor(route, options) {
    const { state, catalog, providers, nowMs, radius, worldScope, excludedRouteIds } = options;
    if (route.disabled || excludedRouteIds.has(route.routeId)) return null;
    const provider = providers.get(route.providerType || "pathing-collect");
    if (!provider) return null;
    const learning = getRouteLearning(state, route);
    if (learning?.isolatedUntilMs > nowMs) return null;
    const budgets = budgetEstimate(route, provider, learning, options);
    if (!budgets) return null;
    const { expectedYields, blockedYieldItems } = estimateReadyYields(route, learning, state, catalog, nowMs, radius, worldScope);
    const totalExpected = Object.values(expectedYields).reduce((total, amount) => total + amount, 0);
    if (totalExpected <= 0) return null;
    const remainingQuota = route.quotaTag
        ? getRemainingQuota(state, route.quotaTag, nowMs, catalog.quotaCaps) : Infinity;
    if (remainingQuota <= 0) return null;
    const quotaCost = route.quotaTag ? positive(route.quotaCost) || totalExpected : 0;
    const quotaRatio = quotaCost > 0 ? Math.min(1, remainingQuota / quotaCost) : 1;
    return {
        ...budgets, route, provider, expectedYields, blockedYieldItems, quotaCost, remainingQuota, quotaRatio,
        exploratory: !learning?.sampleCount,
        successProbability: Math.max(0, Math.min(1, numberOr(learning?.successRateEwma, 0.8))),
    };
}

// 同层优先计入高优先级需求。短期同物品需求可累加，长期多组库存目标共用同一份净增。
function scoreCandidate(candidate, rows, layer, { state, catalog, userOverrides }) {
    const amounts = new Map();
    let priority = -Infinity;
    let marginalValue = 0;
    for (const row of rows) {
        const { item, need, weight } = row;
        const used = amounts.get(item) || 0;
        const expected = positive(candidate.expectedYields[item]) * candidate.quotaRatio;
        const stock = state.inventory?.[item];
        const headroom = stock?.status !== "unknown" && typeof stock?.count === "number"
            ? Math.max(0, catalog.getItemCap(item) - stock.count) : Infinity;
        const available = Math.min(expected, headroom) - used;
        const incremental = layer === "longTerm" ? need - used : need;
        const useful = Math.min(incremental, available);
        if (!(useful > 0)) continue;
        amounts.set(item, used + useful);
        priority = Math.max(priority, row.priority);
        marginalValue += useful * (positive(weight) || catalog.getItemWeight(item, userOverrides));
    }
    if (!(marginalValue > 0)) return null;
    const score = marginalValue * candidate.successProbability / Math.max(1000, candidate.totalMs);
    return { ...candidate, layer, priority, marginalValue, usefulYields: Object.fromEntries(amounts), score };
}

function selectLayer(candidates, rows, layer, options) {
    const demands = (rows || []).filter(row => positive(row.need)).map(row => ({
        ...row, priority: numberOr(Number(row.priority), 0),
    })).sort((a, b) => b.priority - a.priority || positive(b.weight) - positive(a.weight));
    const scored = candidates.map(candidate => scoreCandidate(candidate, demands, layer, options)).filter(Boolean);
    const testedCoverage = new Set(scored.filter(candidate => !candidate.exploratory && candidate.successProbability > 0)
        .flatMap(candidate => Object.keys(candidate.usefulYields)));
    return scored.filter(candidate => !candidate.exploratory || candidate.totalMs <= options.remainingExploreMs ||
        Object.keys(candidate.usefulYields).some(item => !testedCoverage.has(item)))
        .sort((a, b) => b.priority - a.priority || b.score - a.score || a.totalMs - b.totalMs ||
            a.route.routeId.localeCompare(b.route.routeId))[0] || null;
}

// 先筛可运行路线，再逐层选择，预算或冷却完全阻塞短单时可继续长期目标。
export function selectNextRoute({
    routes, demand, state, catalog, currentParty = null, remainingMs = Infinity, remainingExploreMs = Infinity,
    nowMs = Date.now(), radius = 4, worldScope = "self", userOverrides = {},
    resolveItemTab = () => null, providers = phaseOneProviders, availableParties, excludedRouteIds = [],
}) {
    const options = {
        state, catalog, currentParty, remainingMs, remainingExploreMs, nowMs, radius, worldScope,
        userOverrides, resolveItemTab, providers, availableParties: availableParties && new Set(availableParties),
        excludedRouteIds: new Set(excludedRouteIds),
    };
    const candidates = routes.map(route => candidateFor(route, options)).filter(Boolean);
    return selectLayer(candidates, demand.shortTerm, "shortTerm", options) ||
        selectLayer(candidates, demand.longTerm, "longTerm", options);
}
