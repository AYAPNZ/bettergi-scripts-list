// Provider 只定义路线计划与执行契约，执行时由调用方注入宿主能力。
export function createProviderRegistry(providers) {
    const registry = new Map();
    for (const provider of providers) {
        if (!provider.type || typeof provider.describe !== "function" || typeof provider.execute !== "function") {
            throw new Error("路线执行器必须提供类型、计划和执行方法");
        }
        if (registry.has(provider.type)) throw new Error(`路线执行器重复注册：${provider.type}`);
        registry.set(provider.type, provider);
    }
    return registry;
}

const pathing = {
    describe(route) {
        return {
            estimatedDurationMs: route.estimatedDurationMs || 15000,
            scanCount: route.requiresInventoryDiff ? 2 : 0,
        };
    },
    execute(route, { runPathing }) {
        return runPathing(route.relPath);
    },
};

export const phaseOneProviders = createProviderRegistry([
    { ...pathing, type: "pathing-collect" },
    { ...pathing, type: "monster-farm" },
]);

export const reservedProviderTypes = Object.freeze([
    "woodcutting", "fishing", "cooking", "processing", "alchemy", "craft", "shop",
]);
