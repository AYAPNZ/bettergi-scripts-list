import { createNativeLab, createPackedBmpReader } from "./lab-ink.js";
import { dispose, disposeAll, keep, scratch, using, write } from "./native.js";

const SPORE_NAMES = new Set(["蘑菇", "微光角菌", "金蕨", "析晶褶伞"]);
const SEED_SUFFIXES = { 种: "种子", 孢: "孢子", 样: "样本" };

export function seedSuffixFor(name) {
    return name === "海灵芝" ? "样本" : SPORE_NAMES.has(name) ? "孢子" : "种子";
}

export function formatSeedLogName(name, suffix = seedSuffixFor(name)) {
    return `「${name}」的${suffix}`;
}

export function normalizeText(text) {
    return String(text ?? "").normalize("NFKC").replace(/[\p{White_Space}·・•.\-—_'’",，。:：;；\/\\]/gu, "");
}

export function parseSeedText(text) {
    const match = /^[「『]([^「『」』]+)[」』]的?([种孢样]).?$/u.exec(normalizeText(text));
    if (!match) return null;
    const [, name, suffixStart] = match;
    const expected = seedSuffixFor(name);
    return { name, suffix: expected === "种子" ? SEED_SUFFIXES[suffixStart] : expected };
}

export function projectTextLeftToRight(columns) {
    const width = columns.length;
    const left = columns.findIndex(count => count >= 2);
    if (left < 0) return null;
    const maxGap = Math.max(36, Math.round(48 * width / 280));
    const margin = Math.max(4, Math.round(8 * width / 280));
    let right = left;
    let active = 1;
    for (let x = left + 1; x < width && x - right <= maxGap; x++) {
        if (columns[x] >= 2) {
            right = x;
            active++;
        }
    }
    return {
        left: Math.max(0, left - margin), right: Math.min(width, right + 1 + margin),
        active, span: right + 1 - left,
    };
}

export function eligibleCrop(brightCount, bounds) {
    return brightCount >= 40 && bounds?.active >= 8 && bounds.right - bounds.left >= 16 && bounds.span >= 8;
}

export function createOcrFallback(runtime, { now = Date.now, checkCancelled = () => {}, allowRawOcrRetry = true } = {}) {
    const { oc, ImageRegion, RecognitionObject } = runtime;
    const cv = oc.Cv2;
    const resources = [];
    let lab, reader, mask, sum, bytes, padded;
    function close() {
        try { disposeAll(resources); } finally {
            try { reader?.close(); } finally { lab?.close(); }
        }
    }
    try {
        lab = createNativeLab(runtime, now, checkCancelled);
        reader = createPackedBmpReader(runtime, checkCancelled);
        [mask, sum, bytes, padded] = Array.from({ length: 4 }, () => scratch(runtime, resources));
    } catch (error) {
        close();
        throw error;
    }

    function projection(mat, min, autoContrast = false) {
        return using(oc.InputArray.Create(mat), input => {
            const binary = oc.ThresholdTypes.Binary;
            const pivot = autoContrast ? write(oc, mask.mat, dst =>
                cv.Threshold(input, dst, 0, 255, oc.ThresholdTypes.Otsu)) : 0;
            if (pivot < min - 1) write(oc, mask.mat, dst => cv.Threshold(input, dst, min - 1, 255, binary));
            const dense = mat.Rows * mat.Cols * 0.7;
            let count = cv.CountNonZero(mask.input);
            if (autoContrast && pivot > 0 && count > dense) {
                // 雪地可能比文字更接近 Lab 参考色。密集背景出现时取 Otsu 的稀疏一侧。
                write(oc, mask.mat, dst => cv.Threshold(input, dst, pivot, 255, oc.ThresholdTypes.BinaryInv));
                count = cv.CountNonZero(mask.input);
            }
            if (count < 40 || count > dense) return { count, bounds: null };
            write(oc, sum.mat, dst => cv.Reduce(mask.input, dst, oc.ReduceDimension.Row,
                oc.ReduceTypes.Sum, oc.MatType.CV_32SC1.Value));
            write(oc, bytes.mat, dst => sum.mat.ConvertTo(dst, oc.MatType.CV_8UC1, 1 / 255));
            return { count, bounds: projectTextLeftToRight(reader.read(bytes.mat)) };
        });
    }

    function prepare(bgr, schemeResult) {
        checkCancelled();
        const { ink, brightness, brightCount } = lab.convert(bgr, schemeResult ?? {});
        const bounds = brightCount >= 40 ? projection(ink, 161, true).bounds : null;
        if (!eligibleCrop(brightCount, bounds)) {
            // 低亮字可走原图，稀疏光斑需先过较低亮度的同一列投影门槛。
            const weak = allowRawOcrRetry ? projection(brightness, 100) : null;
            return { image: null, rawEligible: weak !== null && eligibleCrop(weak.count, weak.bounds) };
        }
        const image = using(mask.mat.SubMat(0, ink.Rows, bounds.left, bounds.right), text =>
            using(oc.InputArray.Create(text), input => {
                write(oc, padded.mat, dst => cv.CopyMakeBorder(input, dst, 4, 4, 4, 4,
                    oc.BorderTypes.Isolated, oc.Scalar.All(0)));
                write(oc, padded.mat, dst => cv.BitwiseNot(padded.input, dst));
                return padded.mat.CvtColor(oc.ColorConversionCodes.GRAY2BGR);
            }));
        return { image, rawEligible: true };
    }

    function read(frame, { x, y, w, h }) {
        checkCancelled();
        const ro = RecognitionObject.ocr(x, y, w, h);
        ro.DrawOnWindow = false;
        const hits = frame.findMulti(ro);
        const count = hits?.count ?? hits?.Count ?? hits?.length ?? hits?.Length;
        if (!Number.isSafeInteger(count) || count < 0) throw new Error("OCR 返回的列表长度无效");
        const regions = [];
        try {
            for (let i = 0; i < count; i++) keep(regions, hits[i]);
            return regions.map(hit => hit.text ?? hit.Text ?? "").join(" ").trim();
        } finally {
            disposeAll(regions);
        }
    }

    function run(frame, rect, bgr, schemeResult) {
        const start = now();
        const { image, rawEligible } = prepare(bgr, schemeResult);
        const prepared = now();
        let text = "";
        let cleanMs = null;
        let rawMs = null;
        if (image) {
            let area;
            try {
                area = new ImageRegion(image, 0, 0);
                text = read(area, { x: 0, y: 0, w: image.Width, h: image.Height });
            } finally {
                // 构造成功后，ImageRegion 持有并释放 SrcMat。
                dispose(area ?? image);
            }
            cleanMs = now() - prepared;
        }
        if (!normalizeText(text) && allowRawOcrRetry && rawEligible) {
            const rawStart = now();
            text = read(frame, rect);
            rawMs = now() - rawStart;
        }
        const normalized = normalizeText(text);
        const seed = parseSeedText(normalized);
        return {
            name: seed?.name ?? normalized, itemName: seed?.name ?? normalized,
            logName: seed ? formatSeedLogName(seed.name, seed.suffix) : normalized,
            seedSuffix: seed?.suffix ?? null, ocrText: text.replace(/\s+/gu, " ").trim(), isSeed: seed !== null,
            emptyCrop: !image, prepMs: prepared - start, cleanMs, rawMs, totalMs: now() - start,
        };
    }

    return { run, close };
}
