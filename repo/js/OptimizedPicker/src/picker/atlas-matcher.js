import { decodeBase64, encodeBase64 } from "./bitmap.js";
import { DEFAULT_BLACKLIST, isValidItemName } from "./filter.js";
import { createEarlyFadeInk, createNativeLab, createPackedBmpReader } from "./lab-ink.js";
import { COARSE_SIZE, COLOR_NAMES, coarseSimilarity, describeCoarse, lengthOrder, selectTop8 } from "./match-math.js";
import { disposeAll, keep, scratch, using, write } from "./native.js";
import { normalizeText } from "./ocr-fallback.js";

const W = 140;
const H = 28;
const TEMPLATE_H = 26;
const SEED_W = 102;
const SEED_X = 17;
const LAST_SEED_X = 20;
export const LEARNED_PATH = "learned-templates.json";
export const LEARNED_LIMIT = 200;

// 白手图标只匹配这些可直接捕捉的生物。
export const WHITE_HAND_CREATURES = Object.freeze([
    "风晶蝶", "岩晶蝶", "雷晶蝶", "冰晶蝶", "草晶蝶", "火晶蝶", "水晶蝶",
    "青蛙", "泥蛙", "蓝蛙", "丛林树蛙", "红角蜥", "绿角蜥", "蓝角蜥", "赤尾蜥", "嗜髓蜥",
    "太阳蟹", "将军蟹", "海蓝蟹", "薄红蟹", "黄金蟹", "蓝鳍鲈鱼", "黄金鲈鱼", "黑背鲈鱼",
    "晴天鳅鳅", "落日鳅鳅", "金鳅鳅", "流沙鳗鳗", "深海鳗鳗", "藤纹陆鳗鳗", "赤鳍陆鳗鳗",
    "蝴蝶", "萤火虫", "吉光虫", "冰魄虫", "固晶甲虫", "晶矿虫", "月萤虫", "燃素蜜虫", "子探测单元",
]);

export const WHITE_SETTINGS_ITEMS = Object.freeze(["镇压沙暴"]);

const grayGreen = Object.freeze(["灰", "绿"]);
const grayGreenBlue = Object.freeze(["灰", "绿", "蓝"]);
const bluePurple = Object.freeze(["蓝", "紫"]);

// 多稀有度圣遗物按部位和颜色判重，其余物品只按名称判重。
export const MULTI_RARITY_ARTIFACT_COLORS = Object.freeze({
    __proto__: null,
    冒险家之花: grayGreen, 冒险家头带: grayGreen, 冒险家尾羽: grayGreen, 冒险家怀表: grayGreen, 冒险家金杯: grayGreen,
    幸运儿之杯: grayGreen, 幸运儿沙漏: grayGreen, 幸运儿绿花: grayGreen, 幸运儿银冠: grayGreen, 幸运儿鹰羽: grayGreen,
    游医的怀钟: grayGreenBlue, 游医的方巾: grayGreenBlue, 游医的枭羽: grayGreenBlue, 游医的药壶: grayGreenBlue, 游医的银莲: grayGreenBlue,
    战狂的时计: bluePurple, 战狂的翎羽: bluePurple, 战狂的蔷薇: bluePurple, 战狂的骨杯: bluePurple, 战狂的鬼面: bluePurple,
    教官的帽子: bluePurple, 教官的怀表: bluePurple, 教官的羽饰: bluePurple, 教官的胸花: bluePurple, 教官的茶杯: bluePurple,
    流放者之杯: bluePurple, 流放者之羽: bluePurple, 流放者之花: bluePurple, 流放者头冠: bluePurple, 流放者怀表: bluePurple,
});

export function isMultiRarityArtifact(name) {
    return MULTI_RARITY_ARTIFACT_COLORS[normalizeText(name)] !== undefined;
}

export function normalizeWhiteHandItems(names) {
    if (!Array.isArray(names) || names.some(name => typeof name !== "string")) return null;
    const normalized = names.map(normalizeText);
    return normalized.every(isValidItemName) ? [...new Set(normalized)].sort() : null;
}

export function canMatchEarlyFade(name) {
    return normalizeText(name) !== "调查";
}

function hasRegisteredTemplate(name, color, templateNames, templateKeys) {
    const colors = MULTI_RARITY_ARTIFACT_COLORS[name];
    if (colors) return colors.includes(color) && (templateKeys?.has(`${color}:${name}`) ?? false);
    return templateNames?.has(name) ?? false;
}

export function canLearnColorFor(name, color, templateNames, templateKeys) {
    name = normalizeText(name);
    const colors = MULTI_RARITY_ARTIFACT_COLORS[name];
    return COLOR_NAMES.includes(color) && (!colors || colors.includes(color))
        && !hasRegisteredTemplate(name, color, templateNames, templateKeys);
}

export function createAtlasMatcher(runtime, now = Date.now, checkCancelled = () => {}) {
    const start = now();
    const { Mat, oc, host, file, log } = runtime;
    const { MatchTemplate, MinMaxLoc, CountNonZero, Resize } = oc.Cv2;
    const createInput = oc.InputArray.Create;
    const resources = [];
    const own = value => keep(resources, value);
    const input = mat => own(createInput(mat));
    const view = (mat, y, yEnd, x, xEnd) => own(mat.SubMat(y, yEnd, x, xEnd));
    const grayType = oc.MatType.CV_8UC1;
    const coarseSize = new oc.Size(35, 13);
    const zero = new oc.Scalar(0);
    const ncc = oc.TemplateMatchModes.CCoeffNormed;
    const buckets = new Map();
    const handBuckets = new Map();
    const settingsBuckets = new Map();
    const uniqueBuckets = new Map();
    const uniqueNames = new Set();
    const inkViews = new Map();
    const earlyInkViews = new Map();
    let whiteHandSet, whiteSettingsSet;
    const templateKeys = new Set();
    const templateNames = new Set();
    const learnedTemplates = [];
    const timings = {};
    let uploadBuffer;
    let lab, alignmentLab, alignmentHalf, reader, marker, markerSearch, emptyLeft, emptyRight, normalCoarseInput, seedViews, halfInk;
    let earlyFade, earlyCoarseInput, earlyHalfInk;
    let normalCoarse, packedNormal, response, seedDest, maximum, maxLocation, extrema;

    function close() {
        uploadBuffer = null;
        inkViews.clear();
        buckets.clear();
        handBuckets.clear();
        settingsBuckets.clear();
        uniqueBuckets.clear();
        uniqueNames.clear();
        earlyInkViews.clear();
        templateKeys.clear();
        templateNames.clear();
        try { disposeAll(resources); } finally {
            try { reader?.close(); } finally {
                try { alignmentLab?.close(); } finally {
                    try { earlyFade?.close(); } finally { lab?.close(); }
                }
            }
        }
    }

    function atlasInput(subMat, width, height, { x, y, w, h }) {
        if (![x, y, w, h].every(Number.isInteger) || x < 0 || y < 0 || w < 1 || h < 1
            || x + w > width || y + h > height) throw new Error("图集切片越界");
        return input(own(subMat(y, y + h, x, x + w)));
    }

    function bucketKey(color, len) {
        return `${color}:${len}`;
    }

    function inkInput(left, right, fade = false) {
        const views = fade ? earlyInkViews : inkViews;
        const key = left * W + right;
        if (!views.has(key)) views.set(key, input(view(fade ? earlyFade.ink : lab.ink, 0, H, left, right)));
        return views.get(key);
    }

    function hasTemplate(name, color) {
        return hasRegisteredTemplate(normalizeText(name), color, templateNames, templateKeys);
    }

    const canLearn = (name, color) => canLearnColorFor(name, color, templateNames, templateKeys);

    function register(t, coarseBytes) {
        const white = t.color === "白";
        t.coarse = describeCoarse(coarseBytes.subarray(0, COARSE_SIZE));
        t.seedCoarse = white ? describeCoarse(coarseBytes.subarray(COARSE_SIZE)) : null;
        t.normalSearch = inkInput(0, t.w);
        t.seedSearch = white ? inkInput(SEED_X, LAST_SEED_X + Math.min(SEED_W, t.w)) : null;
        const key = bucketKey(t.color, t.len);
        if (!buckets.has(key)) buckets.set(key, []);
        buckets.get(key).push(t);
        const name = normalizeText(t.name);
        const handEligible = white && name !== "调查" && whiteHandSet.has(name);
        const settingsEligible = white && name !== "调查" && whiteSettingsSet.has(name);
        const earlyEligible = canMatchEarlyFade(name) && !whiteSettingsSet.has(name) && !uniqueNames.has(name);
        if (handEligible) {
            if (!handBuckets.has(t.len)) handBuckets.set(t.len, []);
            handBuckets.get(t.len).push(t);
        }
        if (settingsEligible) {
            if (!settingsBuckets.has(t.len)) settingsBuckets.set(t.len, []);
            settingsBuckets.get(t.len).push(t);
        }
        if (earlyEligible) {
            uniqueNames.add(name);
            if (!uniqueBuckets.has(t.len)) uniqueBuckets.set(t.len, []);
            uniqueBuckets.get(t.len).push(t);
        }
        if (handEligible || settingsEligible || earlyEligible) {
            t.earlySearch = inkInput(0, t.w, true);
        }
        templateKeys.add(`${t.color}:${name}`);
        templateNames.add(name);
    }

    function addLearnedTemplate({ name, itemName = name, color, len, w, h, gray, c, learnedAt = new Date().toISOString() }) {
        if (learnedTemplates.length >= LEARNED_LIMIT || typeof name !== "string" || !isValidItemName(name)
            || name !== normalizeText(name) || DEFAULT_BLACKLIST.includes(name) || !canLearn(name, color)
            || typeof itemName !== "string" || !itemName || ![2, 3, 4, 5].includes(len)
            || !Number.isInteger(w) || w < 24 || w > W || h !== TEMPLATE_H || !(gray instanceof Uint8Array)
            || gray.length !== w * h || !gray.some(value => value !== gray[0])) return false;
        let coarse;
        try { coarse = decodeBase64(c); } catch { return false; }
        if (coarse.length !== COARSE_SIZE * (color === "白" ? 2 : 1)) return false;

        const mats = [];
        try {
            // BMP 编码提供 ClearScript 可写的 CLR byte[]。克隆后模板拥有独立像素，缓冲区可以复用。
            uploadBuffer ??= using(new Mat(TEMPLATE_H, W, grayType, zero), blank => blank.ToBytes(".bmp"));
            for (let i = 0; i < gray.length; i++) {
                if ((i & 255) === 0) checkCancelled();
                uploadBuffer[i] = host.toByte(gray[i]);
            }
            const mat = keep(mats, using(Mat.FromPixelData(h, w, grayType, uploadBuffer), data => data.Clone()));
            const normal = keep(mats, createInput(mat));
            const seed = color === "白" && w > SEED_W
                ? keep(mats, createInput(keep(mats, mat.SubMat(0, h, 0, SEED_W)))) : normal;
            const record = { name, itemName, color, len, w, h, learnedAt, g: encodeBase64(gray), c };
            register({ name, itemName, color, len, w, normal, seed }, coarse);
            resources.push(...mats);
            mats.length = 0;
            learnedTemplates.push(record);
            return true;
        } finally {
            disposeAll(mats);
        }
    }

    function saveLearnedTemplates() {
        const content = JSON.stringify({ version: 1, templates: learnedTemplates });
        if (file.writeTextSync(LEARNED_PATH, content) === false) throw new Error("宿主返回写入失败");
    }

    function loadLearnedTemplates() {
        let text;
        try { text = file.readTextSync(LEARNED_PATH); } catch { return; }
        if (!text?.trim()) return;
        let saved;
        try { saved = JSON.parse(text); } catch { return; }
        if (saved?.version !== 1 || !Array.isArray(saved.templates)) return;
        for (const record of saved.templates) {
            if (learnedTemplates.length >= LEARNED_LIMIT) break;
            checkCancelled();
            let gray;
            try { gray = decodeBase64(record?.g); } catch { continue; }
            addLearnedTemplate({ ...record, gray });
        }
        const removed = saved.templates.length - learnedTemplates.length;
        if (!removed) return;
        checkCancelled();
        try {
            saveLearnedTemplates();
        } catch (error) {
            log.error("保存清理后的学习模板失败，{Error}", String(error?.message ?? error));
            return;
        }
        log.info("已清理 {Count} 条重复或过期学习模板", removed);
    }

    try {
        const meta = JSON.parse(file.readTextSync("assets/mojang-meta.json"));
        if (!Array.isArray(meta.templates) || meta.templates.length < 1 || meta.seedMarker?.w !== 9 || meta.seedMarker?.h !== 23) {
            throw new Error("图集应包含至少一张模板与 9×23 化种匣标记");
        }
        whiteHandSet = new Set(normalizeWhiteHandItems(meta.whiteHandItems) ?? WHITE_HAND_CREATURES);
        whiteSettingsSet = new Set(normalizeWhiteHandItems(meta.whiteSettingsItems) ?? WHITE_SETTINGS_ITEMS);
        timings.metadataMs = now() - start;
        const atlasStarted = now();
        const { atlasWidth, atlasHeight } = meta;
        const gray = using(file.readImageMatSync("assets/mojang-atlas.png"), atlasBgr => {
            if (atlasBgr?.Type().Value !== oc.MatType.CV_8UC3.Value
                || atlasBgr.Cols !== atlasWidth || atlasBgr.Rows !== atlasHeight) {
                throw new Error("图集加载后的 BGR 尺寸或类型与元数据不符");
            }
            return own(atlasBgr.ExtractChannel(0));
        });
        timings.decodeMs = now() - atlasStarted;
        const subMat = gray.SubMat;
        const templates = meta.templates.map(({ c, ...t }) => {
            checkCancelled();
            if (t.w > W || t.h !== TEMPLATE_H || !COLOR_NAMES.includes(t.color) || ![2, 3, 4, 5].includes(t.len)) {
                throw new Error(`图集模板无效 ${t.name}`);
            }
            const normal = atlasInput(subMat, atlasWidth, atlasHeight, t);
            const seed = t.w > SEED_W ? atlasInput(subMat, atlasWidth, atlasHeight, { ...t, w: SEED_W }) : normal;
            return { ...t, normal, seed };
        });
        marker = atlasInput(subMat, atlasWidth, atlasHeight, meta.seedMarker);
        timings.atlasMs = now() - atlasStarted;
        timings.sliceMs = timings.atlasMs - timings.decodeMs;
        const setupStarted = now();
        lab = createNativeLab(runtime, now, checkCancelled, W);
        earlyFade = createEarlyFadeInk(runtime, now, checkCancelled, W);
        reader = createPackedBmpReader(runtime, checkCancelled);
        // 末列常驻零，可直接用三通道头编码 BMP，省掉每次 CopyMakeBorder 与 Reshape。
        const normalPackedMat = own(new Mat(13, 36, grayType, zero));
        normalCoarse = view(normalPackedMat, 0, 13, 0, 35);
        packedNormal = input(own(normalPackedMat.Reshape(3, 13)));
        response = scratch(runtime, resources);
        const seedScratch = own(new Mat(TEMPLATE_H, W, grayType, zero));
        seedDest = view(seedScratch, 0, TEMPLATE_H, 0, SEED_W);
        const stack = own(new Mat(52, 36, grayType, zero));
        const seedScratchInput = input(seedScratch);
        const min = host.newVar(host.toDouble(0));
        maximum = host.newVar(host.toDouble(0));
        const minLocation = host.newVar(new oc.Point(0, 0));
        maxLocation = host.newVar(new oc.Point(0, 0));
        extrema = [min.out, maximum.out, minLocation.out, maxLocation.out];
        markerSearch = inkInput(4, 17);
        emptyLeft = input(view(lab.ink, 0, 26, 0, 4));
        emptyRight = input(view(lab.ink, 0, 26, 13, 17));
        normalCoarseInput = input(view(lab.ink, 1, 27, 0, W));
        const halfViews = ink => ({
            mat: own(new Mat(H - 1, W, grayType, zero)),
            top: input(view(ink, 0, H - 1, 0, W)),
            bot: input(view(ink, 1, H, 0, W)),
        });
        halfInk = halfViews(lab.ink);
        earlyCoarseInput = input(view(earlyFade.ink, 1, 27, 0, W));
        earlyHalfInk = halfViews(earlyFade.ink);
        seedViews = {
            input: seedScratchInput, packed: input(own(stack.Reshape(3, 52))),
            shifts: Array.from({ length: 4 }, (_, i) => ({
                source: view(lab.ink, 1, 27, SEED_X + i, SEED_X + i + SEED_W),
                dest: view(stack, i * 13, (i + 1) * 13, 0, 35),
            })),
        };
        for (const [i, t] of templates.entries()) {
            checkCancelled();
            const bytes = decodeBase64(meta.templates[i].c);
            const white = t.color === "白";
            if (bytes.length !== COARSE_SIZE * (white ? 2 : 1)) throw new Error(`粗特征无效 ${t.name}`);
            register(t, bytes);
        }
        loadLearnedTemplates();
        timings.setupMs = now() - setupStarted;
        const warmStarted = now();
        // OpenCV 首次浮点 Lab 会初始化查找表，在首次抓图前完成。
        using(new Mat(H, W, oc.MatType.CV_8UC3, oc.Scalar.All(255)), sample => lab.convert(sample));
        // 同时绑定编码的 CLR out 参数并预热两种打包尺寸。
        coarseBytes(false);
        coarseBytes(true);
        timings.warmupMs = now() - warmStarted;
        timings.totalMs = now() - start;
    } catch (error) {
        close();
        throw error;
    }

    function score(search, template, x) {
        write(oc, response.mat, dst => MatchTemplate(search, template, dst, ncc));
        MinMaxLoc(response.input, ...extrema);
        const best = Number(maximum.value);
        if (!Number.isFinite(best)) return { score: 0, dx: x, dy: 0 };
        const location = maxLocation.value;
        return { score: best, dx: x + location.X, dy: location.Y };
    }

    // 滚动列表停在半像素纵坐标时（如 y=359.5），相邻两行均值可补测 0.5px 纵向相位。
    function prepareHalfInk(phase = halfInk) {
        write(oc, phase.mat, dst => oc.Cv2.AddWeighted(phase.top, 0.5, phase.bot, 0.5, 0, dst));
    }

    function scoreHalf(template, seed, phase = halfInk) {
        const left = seed ? SEED_X : 0;
        const right = seed ? LAST_SEED_X + Math.min(SEED_W, template.w) : template.w;
        return using(phase.mat.SubMat(0, H - 1, left, right), sub =>
            using(createInput(sub), search => score(search, seed ? template.seed : template.normal, left)));
    }

    // 扩展图像使用独立缓冲，保留首轮 140 列的墨水图及其常驻模板视图。
    function alignedInk(bgr) {
        alignmentLab ??= createNativeLab(runtime, now, checkCancelled);
        alignmentHalf ??= own(new Mat());
        const { ink, ms } = alignmentLab.convert(bgr);
        using(ink.SubMat(0, H - 1, 0, ink.Cols), top =>
            using(ink.SubMat(1, H, 0, ink.Cols), bottom =>
                using(createInput(top), a => using(createInput(bottom), b =>
                    write(oc, alignmentHalf, dst => oc.Cv2.AddWeighted(a, 0.5, b, 0.5, 0, dst))))));
        return { ink, ms };
    }

    function scoreAligned(ink, template, seed, padLeft, padRight) {
        const left = seed ? SEED_X : 0;
        const width = seed ? LAST_SEED_X - SEED_X + Math.min(SEED_W, template.w) : template.w;
        const reference = seed ? template.seed : template.normal;
        const search = mat => using(mat.SubMat(0, mat.Rows, left, left + width + padLeft + padRight), sub =>
            using(createInput(sub), input => score(input, reference, left - padLeft)));
        const full = search(ink);
        const half = search(alignmentHalf);
        return half.score > full.score ? half : full;
    }

    function isSeedRow(judged) {
        return judged.colorName === "白" && score(markerSearch, marker, 4).score >= 0.90
            && CountNonZero(emptyLeft) <= 2 && CountNonZero(emptyRight) <= 2;
    }

    function resize(source, dest) {
        write(oc, dest, dst => Resize(source, dst, coarseSize, 0, 0, oc.InterpolationFlags.Area));
    }

    function unpackCoarse(packed, rows) {
        const bytes = reader.readPacked(packed, 12, rows);
        const compact = new Uint8Array(35 * rows);
        for (let y = 0; y < rows; y++) compact.set(bytes.subarray(y * 36, y * 36 + 35), y * 35);
        return compact;
    }

    function coarseBytes(seed, coarseInput = normalCoarseInput) {
        if (!seed) {
            resize(coarseInput, normalCoarse);
            return unpackCoarse(packedNormal, 13);
        }
        // 右侧 38 列初始为零，四个偏移均只覆盖左侧 102 列。
        for (const { source, dest } of seedViews.shifts) {
            checkCancelled();
            source.CopyTo(seedDest);
            resize(seedViews.input, dest);
        }
        return unpackCoarse(seedViews.packed, 52);
    }

    function match(bgr, threshold, mode, withPaddedText) {
        const started = now();
        const whiteBuckets = mode === "hand" ? handBuckets : mode === "settings" ? settingsBuckets : null;
        const { ink, brightness, ms, ...judged } = lab.convert(bgr, undefined, Boolean(whiteBuckets));
        const seedStart = whiteBuckets ? 0 : now();
        const isSeed = !whiteBuckets && isSeedRow(judged);
        const times = {
            schemeACppLabMs: ms, schemeASeedMs: whiteBuckets ? 0 : now() - seedStart, schemeACoarseTransferMs: 0,
            schemeACoarseRankMs: 0, schemeATop8MatchMs: 0, schemeATotalMs: 0,
        };
        let templateCount = 0;
        let nccCount = 0;
        let best = -Infinity;
        let normalDescriptors, seedDescriptors;
        const scores = new Map();

        function scan(seed, early, output = scores) {
            let descriptors;
            for (const len of lengthOrder(seed ? 2 : (early ?? judged).estLen)) {
                checkCancelled();
                const bucket = whiteBuckets ? whiteBuckets.get(len)
                    : early ? uniqueBuckets.get(len) : buckets.get(bucketKey(judged.colorName, len));
                if (!bucket?.length) continue;
                templateCount += bucket.length;
                let candidates = bucket;
                // 白色交互小桶直接跑 NCC，省去粗特征的 BMP 搬运。
                if (!whiteBuckets || bucket.length > 8) {
                    if (!descriptors) {
                        const start = now();
                        const bytes = coarseBytes(seed, early ? earlyCoarseInput : normalCoarseInput);
                        times.schemeACoarseTransferMs += now() - start;
                        const rankStart = now();
                        descriptors = Array.from({ length: seed ? 4 : 1 }, (_, i) =>
                            describeCoarse(bytes.subarray(i * COARSE_SIZE, (i + 1) * COARSE_SIZE)));
                        if (!early) {
                            if (seed) seedDescriptors = descriptors;
                            else normalDescriptors = descriptors;
                        }
                        times.schemeACoarseRankMs += now() - rankStart;
                    }
                    const rankStart = now();
                    candidates = selectTop8(bucket, descriptors, seed, checkCancelled);
                    times.schemeACoarseRankMs += now() - rankStart;
                }
                const matchStart = now();
                let lenBest = -Infinity, lenSecond = -Infinity;
                for (const template of candidates) {
                    checkCancelled();
                    const result = seed ? score(template.seedSearch, template.seed, SEED_X)
                        : score(early ? template.earlySearch : template.normalSearch, template.normal, 0);
                    const { name, itemName, color, len } = template;
                    if (!output.has(template) || result.score > output.get(template).score) {
                        output.set(template, { name, itemName, color, len, ...result, seedView: seed });
                    }
                    nccCount++;
                    if (result.score > lenBest) {
                        lenSecond = lenBest;
                        lenBest = result.score;
                    } else {
                        lenSecond = Math.max(lenSecond, result.score);
                    }
                }
                times.schemeATop8MatchMs += now() - matchStart;
                best = Math.max(best, lenBest);
                if (!early && lenBest > threshold) break;
                if (early && lenBest >= threshold && (lenSecond === -Infinity || lenBest - lenSecond >= 0.06)) break;
            }
        }

        if (judged.brightCount > 0 && (!whiteBuckets || judged.colorName === "白")) {
            if (isSeed) scan(true);
            if (!isSeed || best < threshold) scan(false);
        }
        function refineHalf(ranked, phase) {
            const topScore = ranked[0]?.[1].score;
            if (!(topScore >= 0.65 && topScore < threshold)) return;
            const matchStart = now();
            prepareHalfInk(phase);
            for (const pair of ranked.slice(0, 2)) {
                const [template, entry] = pair;
                if (phase === halfInk && entry.score < 0.65) break;
                checkCancelled();
                const res = scoreHalf(template, entry.seedView, phase);
                nccCount++;
                if (res.score > entry.score) pair[1] = { ...entry, ...res };
            }
            ranked.sort((a, b) => b[1].score - a[1].score);
            times.schemeATop8MatchMs += now() - matchStart;
        }
        const rank = entries => [...entries].sort((a, b) => b[1].score - a[1].score);
        const ranked = rank(scores);
        refineHalf(ranked, halfInk);
        const initialScore = ranked[0]?.[1].score;
        // 两列错位可把原位 NCC 压到 0.55 以下，用已有的 4 像素粗特征复核候选形状。
        if (withPaddedText && judged.brightCount > 0 && initialScore < threshold
            && (initialScore >= 0.55 || ranked.slice(0, 3).some(([t, entry]) => {
                const views = entry.seedView ? seedDescriptors : normalDescriptors;
                const target = entry.seedView ? t.seedCoarse : t.coarse;
                return entry.score >= 0.30 && views?.some(view => coarseSimilarity(view, target) >= 0.78);
            }))) {
            withPaddedText((padded, padLeft, padRight) => {
                if (!padLeft && !padRight) return;
                const matchStart = now();
                const { ink, ms } = alignedInk(padded);
                times.schemeACppLabMs += ms;
                for (const pair of ranked.slice(0, 3)) {
                    checkCancelled();
                    const [template, entry] = pair;
                    const res = scoreAligned(ink, template, entry.seedView, padLeft, padRight);
                    nccCount += 2;
                    if (res.score > entry.score) pair[1] = { ...entry, ...res };
                }
                ranked.sort((a, b) => b[1].score - a[1].score);
                times.schemeATop8MatchMs += now() - matchStart - ms;
            });
        }
        let top1 = ranked[0]?.[1] ?? null;
        let top2 = ranked[1]?.[1] ?? null;
        let accepted = top1 !== null && top1.score >= threshold;
        let earlyFadeAccepted = false;
        if (!accepted && !isSeed && (judged.brightCount < 80 || judged.coreV < 235 || (whiteBuckets && judged.colorName !== "白"))) {
            const early = earlyFade.convert(bgr);
            times.schemeACppLabMs += early.ms;
            if (early.active) {
                const earlyScores = new Map();
                scan(false, early, earlyScores);
                const earlyRanked = rank(earlyScores);
                refineHalf(earlyRanked, earlyHalfInk);
                const first = earlyRanked[0]?.[1], second = earlyRanked[1]?.[1] ?? null;
                // 跨颜色匹配必须与次名拉开差距，失败时保留原 Lab 结果和墨水。
                if (first && first.score >= threshold && (!second || first.score - second.score >= 0.06)) {
                    top1 = { ...first, earlyFade: true };
                    top2 = second;
                    accepted = earlyFadeAccepted = true;
                }
            }
        }
        times.schemeATotalMs = now() - started;
        return {
            ...judged, times, top1, top2, isSeed, templateCount, nccCount,
            margin: top1 && top2 ? top1.score - top2.score : null,
            accepted, earlyFade: earlyFadeAccepted,
        };
    }

    const matchBgr = (bgr, threshold = 0.85, withPaddedText) => match(bgr, threshold, "normal", withPaddedText);
    const matchHandBgr = (bgr, threshold = 0.85) => match(bgr, threshold, "hand");
    const matchSettingsBgr = (bgr, threshold = 0.85) => match(bgr, threshold, "settings");

    function findTemplate(name, color) {
        name = normalizeText(name);
        const t = buckets.get(bucketKey(color, [...name].length))?.find(row => normalizeText(row.name) === name);
        return t ? { name: t.name, itemName: t.itemName, color: t.color, len: t.len } : null;
    }

    function confirmBgr(bgr, template, isSeed, threshold = 0.85, withPaddedText) {
        const row = buckets.get(bucketKey(template.color, template.len))?.find(t => t.name === template.name);
        if (!row) return false;
        const name = normalizeText(row.name);
        const seed = template.seedView ?? isSeed;
        const judged = lab.convert(bgr);
        const lowLight = judged.brightCount < 80 || judged.coreV < 235;
        let labRow = row;
        // 淡入代表字形可能来自另一稀有度，满亮后用当前合法颜色确认。
        if (!seed && !lowLight && template.earlyFade && isMultiRarityArtifact(name)
            && judged.colorName !== row.color && MULTI_RARITY_ARTIFACT_COLORS[name].includes(judged.colorName)) {
            labRow = buckets.get(bucketKey(judged.colorName, row.len))?.find(t => normalizeText(t.name) === name);
        }
        if (judged.brightCount && judged.colorName === labRow?.color && (!seed || labRow.seedSearch)) {
            const raw = (seed ? score(labRow.seedSearch, labRow.seed, SEED_X) : score(labRow.normalSearch, labRow.normal, 0)).score;
            if (raw >= threshold) return true;
            if (raw >= 0.65) {
                prepareHalfInk();
                if (scoreHalf(labRow, seed).score >= threshold) return true;
            }
            if (withPaddedText?.((padded, padLeft, padRight) => {
                if (!padLeft && !padRight) return false;
                const { ink } = alignedInk(padded);
                return scoreAligned(ink, labRow, seed, padLeft, padRight).score >= threshold;
            }) === true) return true;
        }
        if (seed || !row.earlySearch || !lowLight) return false;
        if (!earlyFade.convert(bgr).active) return false;
        const raw = score(row.earlySearch, row.normal, 0).score;
        if (raw >= threshold) return true;
        if (raw < 0.65) return false;
        prepareHalfInk(earlyHalfInk);
        return scoreHalf(row, false, earlyHalfInk).score >= threshold;
    }

    function withInk(w, action) {
        return using(lab.ink.SubMat(1, 27, 0, w), action);
    }

    return {
        matchBgr, matchHandBgr, matchSettingsBgr, confirmBgr, findTemplate, close, timings, templateNames, learnedTemplates,
        hasTemplate, addLearnedTemplate,
        canLearnColorFor: canLearn, saveLearnedTemplates,
        withInk, readInk: w => withInk(w, reader.read),
    };
}
