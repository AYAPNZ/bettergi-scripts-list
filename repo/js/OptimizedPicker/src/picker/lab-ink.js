import { readBytes, unpackBmp } from "./bitmap.js";
import { COLOR_NAMES, REF_LABS, estimateLength, labDistanceSquared, srgbToLab } from "./match-math.js";
import { disposeAll, keep, scratch, using, write } from "./native.js";

const H = 28;
const MIN_V = 166;
const LAB_CUTOFF = 80;

export function createPackedBmpReader({ Mat, oc, host }, checkCancelled = () => {}) {
    const resources = [];
    const padded = keep(resources, new Mat());
    const encodeBmp = oc.Cv2.ImEncode;
    let buffer;
    let encoded;

    function readPacked(input, w, h) {
        // 由小图提供便于 ClearScript 绑定 out 参数的 CLR byte[] 类型。
        if (!buffer) {
            buffer = using(new Mat(1, 1, oc.MatType.CV_8UC3, new oc.Scalar(0)), scratch =>
                host.newVar(scratch.ToBytes(".bmp")));
            encoded = buffer.out;
        }
        if (encodeBmp(".bmp", input, encoded) !== true) throw new Error("Cv2.ImEncode BMP 失败");
        const bytes = readBytes(buffer.value, checkCancelled);
        const decoded = unpackBmp(bytes, { w, h }, checkCancelled);
        if (!decoded) throw new Error("BMP 像素解包失败");
        return decoded.bgr;
    }

    function encode(mat, w, h) {
        return using(oc.InputArray.Create(mat), input => readPacked(input, w, h));
    }

    function read(mat) {
        checkCancelled();
        const channels = mat.Channels();
        const w = mat.Cols;
        const h = mat.Rows;
        if (w < 1 || h < 1 || mat.Depth() !== 0 || (channels !== 1 && channels !== 3)) {
            throw new Error("BMP 搬运需要非空 CV_8UC1 或 CV_8UC3 Mat");
        }
        if (channels === 3) return encode(mat, w, h);
        const right = (3 - w % 3) % 3;
        if (right) {
            // Isolated 禁止 CopyMakeBorder 使用子矩阵外的父图像素。
            using(oc.InputArray.Create(mat), src => write(oc, padded, dst =>
                oc.Cv2.CopyMakeBorder(src, dst, 0, 0, 0, right, oc.BorderTypes.Isolated)));
        }
        const bytes = using((right ? padded : mat).Reshape(3, h), packed => encode(packed, (w + right) / 3, h));
        if (!right) return bytes;
        const compact = new Uint8Array(w * h);
        const stride = w + right;
        for (let y = 0; y < h; y++) {
            checkCancelled();
            compact.set(bytes.subarray(y * stride, y * stride + w), y * w);
        }
        return compact;
    }

    return {
        read,
        readPacked,
        close() {
            buffer = encoded = null;
            disposeAll(resources);
        },
    };
}

export function createEarlyFadeInk(runtime, now = Date.now, checkCancelled = () => {}, fixedWidth = 0) {
    const { oc, host } = runtime;
    const cv = oc.Cv2;
    const resources = [];
    const make = (...args) => scratch(runtime, resources, ...args);
    const out = (target, action) => write(oc, target.mat, action);
    const { CV_8UC1 } = oc.MatType;
    const { Row, Column } = oc.ReduceDimension;
    const { Avg, Max } = oc.ReduceTypes;
    const zero = new oc.Scalar(0);
    let topRow, botRow, bgRow, bgValue, bgFull, diffBgr, delta, fgMask, inkMask, earlyInk, min, max;
    try {
        [topRow, botRow, bgRow, bgValue, bgFull, diffBgr, delta, fgMask, inkMask] =
            Array.from({ length: 9 }, () => make());
        earlyInk = fixedWidth ? make(H, fixedWidth, CV_8UC1) : make();
        min = host.newVar(host.toDouble(0));
        max = host.newVar(host.toDouble(0));
    } catch (error) {
        disposeAll(resources);
        throw error;
    }

    function reduceBgr(src, rows, dest) {
        using(src.Reshape(1, rows), flat => using(oc.InputArray.Create(flat), input =>
            write(oc, dest, dst => cv.Reduce(input, dst, Column, Max, -1))));
    }

    function convert(bgr) {
        const start = now();
        checkCancelled();
        const width = bgr.Cols;
        if (bgr.Rows !== H || width < 1 || width > 280 || (fixedWidth && width !== fixedWidth)
            || bgr.Channels() !== 3 || bgr.Depth() !== 0) {
            throw new Error("淡入灰度化需要 1～280×28 的 CV_8UC3 Mat");
        }
        const average = (y, dest) => using(bgr.SubMat(y, y + 2, 0, width), sub =>
            using(oc.InputArray.Create(sub), input => out(dest, dst => cv.Reduce(input, dst, Row, Avg, -1))));
        average(0, topRow);
        average(H - 2, botRow);
        out(bgRow, dst => cv.AddWeighted(topRow.input, 0.5, botRow.input, 0.5, 0, dst));
        bgValue.mat.Create(width, 1, CV_8UC1);
        reduceBgr(bgRow.mat, width, bgValue.mat);
        const bgVMean = cv.Mean(bgValue.input).Val0;
        let maxVal = 0, fgCount = 0, maxX = 0;
        earlyInk.mat.Create(H, width, CV_8UC1);
        const result = active => {
            if (!active) earlyInk.mat.SetTo(zero);
            return { ink: earlyInk.mat, active, bgVMean, maxVal, fgCount, maxX,
                estLen: estimateLength(maxX), ms: now() - start };
        };
        if (bgVMean > 205) return result(false);

        out(bgFull, dst => cv.Repeat(bgRow.input, H, 1, dst));
        using(oc.InputArray.Create(bgr), input => out(diffBgr, dst => cv.Subtract(input, bgFull.input, dst)));
        delta.mat.Create(H, width, CV_8UC1);
        using(delta.mat.Reshape(1, H * width), flat => reduceBgr(diffBgr.mat, H * width, flat));

        const stretch = using(delta.mat.SubMat(2, H - 2, 0, width), inner =>
            using(oc.InputArray.Create(inner), input => {
                cv.MinMaxLoc(input, min.out, max.out);
                maxVal = Number(max.value);
                if (maxVal < 18) return null;
                const countAtLeast = value => {
                    out(fgMask, dst => cv.Threshold(input, dst, value - 1, 255, oc.ThresholdTypes.Binary));
                    return cv.CountNonZero(fgMask.input);
                };
                fgCount = countAtLeast(12);
                if (fgCount < 40) return null;
                const quota = Math.max(1, fgCount - Math.floor(fgCount * 0.90));
                let low = 12, high = Math.round(maxVal);
                while (low < high) {
                    const mid = Math.floor((low + high + 1) / 2);
                    if (countAtLeast(mid) >= quota) low = mid;
                    else high = mid - 1;
                }
                const hi = Math.max(22, low);
                return { hi, lo: Math.max(8, Math.round(hi * 0.25)) };
            }));
        if (!stretch) return result(false);

        const { lo, hi } = stretch;
        const gain = 255 / (hi - lo);
        out(earlyInk, dst => delta.mat.ConvertTo(dst, CV_8UC1, gain, -lo * gain));
        out(inkMask, dst => cv.Threshold(earlyInk.input, dst, 127, 255, oc.ThresholdTypes.Binary));
        const bounds = cv.BoundingRect(inkMask.input);
        maxX = Math.max(0, bounds.X + bounds.Width - 1);
        return result(true);
    }

    return { convert, ink: earlyInk.mat, close: () => disposeAll(resources) };
}

export function createNativeLab(runtime, now = Date.now, checkCancelled = () => {}, fixedWidth = 0) {
    const { oc } = runtime;
    const cv = oc.Cv2;
    const { Threshold, CountNonZero } = cv;
    const resources = [];
    const make = (...args) => scratch(runtime, resources, ...args);
    const out = (target, action) => write(oc, target.mat, action);
    const zero = new oc.Scalar(0);
    const { CV_8UC1, CV_32FC1, CV_32FC3 } = oc.MatType;
    const binary = oc.ThresholdTypes.Binary;
    const bgrToLab = oc.ColorConversionCodes.BGR2Lab;
    const refScalars = REF_LABS.map(([l, a, b]) => new oc.Scalar(l, a, b));
    let hsv, v, bright, coreMask, floatBgr, lab, delta, squared, channelSum, distance, ink, inkMask;

    try {
        [hsv, v, bright, coreMask, floatBgr, lab, delta, squared, distance, inkMask] =
            Array.from({ length: 10 }, () => make());
        channelSum = make(1, 3, CV_32FC1, oc.Scalar.All(1));
        ink = fixedWidth ? make(H, fixedWidth, CV_8UC1) : make();
    } catch (error) {
        disposeAll(resources);
        throw error;
    }

    function threshold(src, target, min) {
        out(target, dst => Threshold(src.input, dst, min - 1, 255, binary));
    }

    function measureCore(input, brightCount, preferBrightCore) {
        const quota = brightCount - Math.ceil(0.7 * (brightCount - 1));
        let low = MIN_V;
        let high = 255;
        let sampled;
        // 白手字形接近满亮，先试 255 和 254，再查找同一个分位值。
        let probe = preferBrightCore ? high : 0;
        while (low < high) {
            sampled = probe || Math.floor((low + high + 1) / 2);
            threshold(v, coreMask, sampled);
            if (CountNonZero(coreMask.input) >= quota) low = sampled;
            else high = sampled - 1;
            probe = preferBrightCore && sampled === 255 ? 254 : 0;
        }
        if (sampled !== low) threshold(v, coreMask, low);
        const mean = cv.Mean(input, coreMask.input);
        return { coreLab: srgbToLab(mean.Val2, mean.Val1, mean.Val0), coreV: Math.max(mean.Val2, mean.Val1, mean.Val0) };
    }

    // 每次只计算一次 Lab 距离。CV_8UC1 的饱和转换直接把负墨水值截为零。
    function convert(bgr, hint, preferBrightCore = false) {
        const start = now();
        checkCancelled();
        const width = bgr.Cols;
        if (bgr.Rows !== H || width < 1 || width > 280 || (fixedWidth && width !== fixedWidth)
            || bgr.Channels() !== 3 || bgr.Depth() !== 0) {
            throw new Error("Lab 灰度化需要 1～280×28 的 CV_8UC3 Mat");
        }
        return using(oc.InputArray.Create(bgr), input => {
            // 8 位 HSV 的 V 与逐通道取最大值逐位相同。
            out(hsv, dst => cv.CvtColor(input, dst, oc.ColorConversionCodes.BGR2HSV));
            out(v, dst => cv.ExtractChannel(hsv.input, dst, 2));
            threshold(v, bright, MIN_V);
            const brightCount = CountNonZero(bright.input);
            let coreLab = null;
            let coreV = 0;
            let coreRefDist = Infinity;
            let colorIndex = 0;
            let maxX = 0;

            if (brightCount === 0) {
                ink.mat.Create(H, width, CV_8UC1);
                ink.mat.SetTo(zero);
            } else {
                const core = hint?.coreLab;
                if (core?.length === 3 && core.every(Number.isFinite) && Number.isFinite(hint.coreV)
                    && refScalars[hint.colorIndex]) {
                    ({ coreLab, coreV, coreRefDist, colorIndex } = hint);
                } else {
                    ({ coreLab, coreV } = measureCore(input, brightCount, preferBrightCore));
                    for (let i = 0; i < REF_LABS.length; i++) {
                        const d = Math.sqrt(labDistanceSquared(coreLab, REF_LABS[i]));
                        if (d < coreRefDist) {
                            coreRefDist = d;
                            colorIndex = i;
                        }
                    }
                }
                const ref = hint && coreRefDist > 28 ? new oc.Scalar(...coreLab) : refScalars[colorIndex];
                checkCancelled();
                out(floatBgr, dst => bgr.ConvertTo(dst, CV_32FC3, 1 / 255));
                out(lab, dst => cv.CvtColor(floatBgr.input, dst, bgrToLab));
                out(delta, dst => cv.Subtract(lab.input, ref, dst));
                out(squared, dst => cv.Multiply(delta.input, delta.input, dst));
                out(distance, dst => cv.Transform(squared.input, dst, channelSum.input));
                out(distance, dst => cv.Sqrt(distance.input, dst));
                out(ink, dst => distance.mat.ConvertTo(dst, CV_8UC1, -255 / LAB_CUTOFF, 255));
                out(ink, dst => cv.BitwiseAnd(ink.input, bright.input, dst));
                if (!hint) {
                    threshold(ink, inkMask, 128);
                    const bounds = cv.BoundingRect(inkMask.input);
                    const rect = bounds.Width > 0 ? bounds : cv.BoundingRect(bright.input);
                    maxX = Math.max(0, rect.X + rect.Width - 1);
                }
            }
            return {
                ink: ink.mat, brightness: v.mat, brightCount, coreLab, coreV, coreRefDist, colorIndex,
                colorName: COLOR_NAMES[colorIndex], maxX, estLen: estimateLength(maxX), ms: now() - start,
            };
        });
    }

    return { convert, ink: ink.mat, close: () => disposeAll(resources) };
}
