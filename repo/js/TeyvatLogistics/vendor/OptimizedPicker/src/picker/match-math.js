const REF_RGB = [
    ["灰", 204, 204, 204],
    ["绿", 172, 255, 69],
    ["蓝", 79, 244, 255],
    ["紫", 249, 152, 255],
    ["白", 255, 255, 255],
];
const LENGTHS = Object.freeze({
    2: Object.freeze([2, 3, 4, 5]),
    3: Object.freeze([3, 2, 4, 5]),
    4: Object.freeze([4, 3, 5, 2]),
    5: Object.freeze([5, 4, 3, 2]),
});


function linearSrgb(channel) {
    const value = channel / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

const SRGB_LUT = Float64Array.from({ length: 256 }, (_, channel) => linearSrgb(channel));

function labF(value) {
    const d = 6 / 29;
    return value > d * d * d ? Math.cbrt(value) : value / (3 * d * d) + 4 / 29;
}

function writeLab(r, g, b, lab) {
    const lr = SRGB_LUT[r] ?? linearSrgb(r);
    const lg = SRGB_LUT[g] ?? linearSrgb(g);
    const lb = SRGB_LUT[b] ?? linearSrgb(b);
    const fx = labF((0.4124564 * lr + 0.3575761 * lg + 0.1804375 * lb) / 0.95047);
    const fy = labF(0.2126729 * lr + 0.7151522 * lg + 0.0721750 * lb);
    const fz = labF((0.0193339 * lr + 0.1191920 * lg + 0.9503041 * lb) / 1.08883);
    lab[0] = 116 * fy - 16;
    lab[1] = 500 * (fx - fy);
    lab[2] = 200 * (fy - fz);
    return lab;
}

export function srgbToLab(r, g, b) {
    return writeLab(r, g, b, [0, 0, 0]);
}

export const REF_LABS = Object.freeze(REF_RGB.map(([, r, g, b]) => Object.freeze(srgbToLab(r, g, b))));
export const COLOR_NAMES = Object.freeze(REF_RGB.map(([name]) => name));

export function labDistanceSquared(a, b) {
    const l = a[0] - b[0];
    const aa = a[1] - b[1];
    const bb = a[2] - b[2];
    return l * l + aa * aa + bb * bb;
}

export function lengthOrder(estLen) {
    return LENGTHS[estLen] ?? LENGTHS[2];
}

export function estimateLength(maxX) {
    return maxX <= 65 ? 2 : maxX <= 94 ? 3 : maxX <= 122 ? 4 : 5;
}

export const COARSE_SIZE = 35 * 13;

// 在 140×26 的前景上做 4×2 盒式平均，截断和缺少的列按零填充。
export function coarseFeatures(gray, stride = 140, width = stride) {
    const coarse = new Uint8Array(COARSE_SIZE);
    for (let y = 0; y < 13; y++) {
        for (let x = 0; x < 35; x++) {
            const left = x * 4;
            const offset = y * 2 * stride + left;
            let sum = 0;
            for (let dx = 0; dx < 4 && left + dx < width; dx++) {
                sum += gray[offset + dx] + gray[offset + stride + dx];
            }
            coarse[y * 35 + x] = Math.round(sum / 8);
        }
    }
    return coarse;
}

export function describeCoarse(values) {
    let squares = 0;
    for (const value of values) squares += value * value;
    return { values, inverseNorm: squares ? 1 / Math.sqrt(squares) : 0 };
}

export function coarseSimilarity(view, target) {
    let dot = 0;
    for (let i = 0; i < COARSE_SIZE; i++) dot += view.values[i] * target.values[i];
    return dot * view.inverseNorm * target.inverseNorm;
}

export function selectTop8(bucket, views, seed, checkCancelled = () => {}) {
    const rankings = bucket.map((template, index) => {
        if ((index & 7) === 0) checkCancelled();
        const target = seed ? template.seedCoarse : template.coarse;
        let score = 0;
        for (const view of views) score = Math.max(score, coarseSimilarity(view, target));
        return { template, index, score };
    });
    // 粗分选出前八个后恢复源顺序，沿用 V2 的 NCC 同分规则。
    return rankings.sort((a, b) => b.score - a.score).slice(0, 8)
        .sort((a, b) => a.index - b.index).map(row => row.template);
}
