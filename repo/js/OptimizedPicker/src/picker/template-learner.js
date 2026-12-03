import { LEARNED_LIMIT } from "./atlas-matcher.js";
import { encodeBase64 } from "./bitmap.js";
import { isValidItemName } from "./filter.js";
import { COARSE_SIZE, coarseFeatures } from "./match-math.js";
import { disposeAll, scratch, using, write } from "./native.js";

const WIDTH = 140;
const HEIGHT = 26;
const SEED_WIDTH = 102;

export function canLearnFromFrame(scheme) {
    return scheme && !scheme.accepted && !scheme.isSeed && scheme.brightCount >= 80
        && scheme.coreV >= (scheme.colorName === "灰" ? 190 : 230);
}

export function createTemplateLearner(runtime, matcher, policy, onLearn) {
    const { oc, log } = runtime;
    const resources = [];
    let previous, response, pending;
    let dirty = false;

    function stable(name, color) {
        previous ??= scratch(runtime, resources);
        response ??= scratch(runtime, resources);
        return matcher.withInk(WIDTH, ink => {
            let count = 1;
            if (pending?.name === name && pending.color === color) {
                using(oc.InputArray.Create(ink), input =>
                    write(oc, response.mat, dst =>
                        oc.Cv2.MatchTemplate(input, previous.input, dst, oc.TemplateMatchModes.CCoeffNormed)));
                if (oc.Cv2.Mean(response.input).Val0 >= 0.95) count = pending.count + 1;
            }
            ink.CopyTo(previous.mat);
            pending = { name, color, count };
            return count >= 3;
        });
    }

    function save() {
        if (!dirty) return;
        try {
            matcher.saveLearnedTemplates();
            dirty = false;
        } catch (error) {
            log.error("保存学习模板失败，{Error}", String(error?.message ?? error));
        }
    }

    function consider(item, scheme, decision) {
        const { name, itemName, leftIcon } = item;
        if (item.isSeed || decision.blacklisted || leftIcon === "monochrome_ui" || !isValidItemName(name)
            || !canLearnFromFrame(scheme) || !matcher.canLearnColorFor(name, scheme.colorName)
            || matcher.learnedTemplates.length >= LEARNED_LIMIT) return;
        const color = scheme.colorName;
        if (!decision.trusted && (policy !== "colored-icon" || leftIcon !== "colored_item")) return;
        // 灰色也可能是尚未完全显亮的白字，已知物品同样需要三帧稳定。
        if ((color === "灰" || !decision.trusted) && !stable(name, color)) return "waiting";
        pending = null;

        const w = Math.min(WIDTH, Math.max(24, scheme.maxX + 2));
        const gray = matcher.readInk(w);
        const coarse = new Uint8Array(COARSE_SIZE * (color === "白" ? 2 : 1));
        coarse.set(coarseFeatures(gray, w));
        if (color === "白") coarse.set(coarseFeatures(gray, w, Math.min(SEED_WIDTH, w)), COARSE_SIZE);
        const learnedAt = new Date().toISOString();
        if (!matcher.addLearnedTemplate({ name, itemName, color, len: scheme.estLen, w, h: HEIGHT,
            gray, c: encodeBase64(coarse), learnedAt })) return;
        dirty = true;
        save();
        onLearn({ name, itemName, color, w, learnedAt });
        log.info("已自动学习新模板：{Name}（{Color}/{Width}px）", name, color, w);
        return "learned";
    }

    return {
        consider,
        reset() { pending = null; },
        close() {
            pending = null;
            try { save(); } finally { disposeAll(resources); }
        },
    };
}
