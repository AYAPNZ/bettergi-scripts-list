export const OCR_POLICIES = ["仅白名单放行（推荐，防误点NPC）", "除黑名单外全部放行"];
export const FILTER_MODES = ["黑名单模式（莫版全集减黑名单）", "白名单模式（仅拾取白名单）"];
export const AUTO_LEARN_POLICIES = ["仅已知采集物字典与白名单（推荐，安全）", "已知字典＋彩色图标未知物（3帧稳定）"];

function number(value, fallback, min, max, integer = true) {
    const parsed = value == null || String(value).trim() === "" ? fallback : Number(value);
    const bounded = Math.min(max, Math.max(min, Number.isFinite(parsed) ? parsed : fallback));
    return integer ? Math.trunc(bounded) : bounded;
}

export function parseConfig(raw = {}) {
    const text = key => String(raw[key] ?? "").trim();
    const duration = text("durationSeconds");
    return {
        durationSeconds: duration && Number(duration) === 0 ? 0 : number(duration, 60, 5, 3600),
        frameIntervalMs: number(raw.frameIntervalMs, 25, 0, 1000),
        pickKey: text("pickKey") || "F",
        matchThreshold: number(raw.matchThreshold, 0.85, 0.5, 1, false),
        interactionDelayMs: number(raw.interactionDelayMs, 96, 0, 500),
        enableRepeatF: raw.enableRepeatF === true,
        repeatFIntervalMs: number(raw.repeatFIntervalMs, 20, 0, 1000),
        confirmIntervalMs: number(raw.confirmIntervalMs, 0, 0, 1000),
        fadeInGraceFrames: number(raw.fadeInGraceFrames, 2, 0, 5),
        enableOcrFallback: raw.enableOcrFallback !== false,
        enableAutoLearn: raw.enableAutoLearn !== false,
        autoLearnPolicy: ["colored-icon", AUTO_LEARN_POLICIES[1]].includes(raw.autoLearnPolicy)
            ? "colored-icon" : "known-only",
        allowRawOcrRetry: raw.allowRawOcrRetry !== false,
        ocrPickPolicy: ["all-non-blacklisted", OCR_POLICIES[1]].includes(raw.ocrPickPolicy)
            ? "all-non-blacklisted" : "whitelist-only",
        enableScroll: raw.enableScroll !== false,
        scrollIntervalMs: number(raw.scrollIntervalMs, 55, 0, 1000),
        scrollAfterIntervalMs: number(raw.scrollAfterIntervalMs, 100, 0, 1000),
        filterMode: ["whitelist", FILTER_MODES[1]].includes(raw.filterMode) ? "whitelist" : "blacklist",
        extraWhiteList: raw.extraWhiteList ?? "",
        extraBlackList: raw.extraBlackList ?? "",
        dryRun: raw.dryRun === true,
        saveReport: raw.saveReport !== false,
    };
}
