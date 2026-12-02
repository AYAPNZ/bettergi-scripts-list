import { normalizeText } from "./ocr-fallback.js";

export const DEFAULT_BLACKLIST = Object.freeze([
    "调查", "烹饪", "观察点", "七天神像", "传送锚点", "合成", "锻造",
    "对话", "查看", "阅读", "坐下", "休息", "进入", "离开",
]);

function list(value) {
    return (Array.isArray(value) ? value : String(value ?? "").split(/[,，、;；\r\n]+/u))
        .map(normalizeText).filter(Boolean);
}

export function isValidItemName(name) {
    return [...name].length >= 2 && /^[\p{L}\p{N}「」()（）]+$/u.test(name)
        && /[\p{Script=Han}]/u.test(name);
}

export function createPickFilter({ filterMode = "blacklist", ocrPickPolicy = "whitelist-only",
    extraWhiteList, extraBlackList, knownItems = [], templateNames } = {}) {
    const white = new Set(list(extraWhiteList));
    const black = new Set([...DEFAULT_BLACKLIST, ...list(extraBlackList)]);
    const known = new Set(Array.from(knownItems, normalizeText));
    function decide({ name, isSeed, source, leftIcon }) {
        const key = normalizeText(name);
        if (!key) return { allowed: false, reason: "unknown" };
        const forms = isSeed ? [key, `「${key}」的种子`, `「${key}」的孢子`, `「${key}」的样本`] : [key];
        const blacklisted = forms.some(form => black.has(form));
        const whitelisted = forms.some(form => white.has(form));
        const trusted = whitelisted || known.has(key) || templateNames?.has(key) === true;
        const result = (allowed, reason) => ({ allowed, reason, blacklisted, trusted });
        if (whitelisted) return result(true, "whitelist");
        if (blacklisted) return result(false, "blacklist");
        if (filterMode === "whitelist") return result(false, "not_whitelisted");
        if (source === "ocr") {
            if (leftIcon === "monochrome_ui") return result(false, "monochrome_ui");
            if (!trusted && ocrPickPolicy !== "all-non-blacklisted") return result(false, "ocr_whitelist_only");
            if (!trusted && !isValidItemName(key)) return result(false, "ocr_noise");
        }
        return result(true, "allowed");
    }
    decide.allowsInvestigate = white.has("调查");
    return decide;
}
