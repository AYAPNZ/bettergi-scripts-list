import { createCatalog } from "../core/catalog.js";
import { NO_ORDER, NO_TARGET } from "./settings-sync.js";

export const RUN_NORMAL = "正常调度执行";
export const RUN_REFRESH = "仅刷新下拉列表与路线索引";
export const RUN_SCAN = "仅校准目标物品背包库存";

// 从宿主设置读取所有表单字段，空白、非法数字和越界值统一在入口处理。
export function readRunSettings(settings) {
    function number(value, fallback, min, max = Infinity) {
        if (value == null || String(value).trim() === "") return fallback;
        const parsed = Number(value);
        return Number.isFinite(parsed) ? Math.max(min, Math.min(max, parsed)) : fallback;
    }
    return {
        runMode: settings.runMode || RUN_NORMAL,
        accountName: settings.accountName || "默认账户",
        orderFile: settings.orderFile || NO_ORDER,
        targetFile: settings.targetFile || NO_TARGET,
        timeBudgetMinutes: settings.timeBudgetMinutes != null && String(settings.timeBudgetMinutes).trim() === ""
            ? 0 : number(settings.timeBudgetMinutes, 30, 0),
        stopAtTime: String(settings.stopAtTime || "").trim(),
        allowShopPurchase: settings.allowShopPurchase === true,
        maxMoraBudget: Math.trunc(number(settings.maxMoraBudget, 50000, 0)),
        exploreRatio: number(settings.exploreRatio, 0.2, 0, 1),
        radius: number(settings.nodeMatchRadius, 4, 3, 5),
        dedupWindowMs: number(settings.nodeDedupWindowSec, 5, 0.1) * 1000,
        pickerConfig: {
            enableRepeatF: settings.pickerEnableRepeatF === true,
            extraBlackList: String(settings.pickerExtraBlackList || ""),
        },
    };
}

// 截止时间取本地当天，已过时立即停止调度。
export function computeDeadline(startMs, { timeBudgetMinutes, stopAtTime }) {
    let deadline = timeBudgetMinutes > 0 ? startMs + timeBudgetMinutes * 60000 : Infinity;
    if (stopAtTime) {
        const time = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(stopAtTime);
        if (!time) throw Error("截止时间须使用 24 小时制 HH:mm");
        const stop = new Date(startMs);
        stop.setHours(Number(time[1]), Number(time[2]), 0, 0);
        deadline = Math.min(deadline, stop.getTime());
    }
    return deadline;
}

// 目录和规则与离线配置工具读取相同的数据源。
export function loadCatalog(readJson) {
    return createCatalog({
        materialCd: readJson("assets/data/material-cd.json"),
        materialAlias: readJson("assets/data/material-alias.json"),
        itemCaps: readJson("assets/data/item-caps.json"),
        defaultWeights: readJson("assets/data/default-weights.json"),
        resourceGroups: readJson("assets/data/resource-groups.json"),
        recipes: readJson("assets/data/recipes.json"),
        backpackCatalog: readJson("vendor/BackpackScanner/assets/meta/catalog.json"),
        customRecipes: readJson("local/recipes-custom.json", {}),
    });
}
