import { decodeBase64 } from "./bitmap.js";

export const STACK_BADGE_WIDTH = 38;
export const STACK_BADGE_HEIGHT = 26;
const W = STACK_BADGE_WIDTH;
const H = STACK_BADGE_HEIGHT;
const DIGIT_W = 12;
const DIGIT_H = 16;
const DIGIT_SIZE = DIGIT_W * DIGIT_H;
const WHITE_MIN = 180;
const DARK_MAX = 65;
const CORE_TOP = 5;
const CORE_BOTTOM = 21;
const MAX_DIGIT_GAP = 4;
const MATCH_THRESHOLD = 0.90;

function analyzePixels(bgr) {
    const white = new Uint8Array(W * H);
    const gray = new Uint8Array(W * H);
    const value = new Uint8Array(W * H);
    for (let i = 0; i < value.length; i++) {
        const j = i * 3;
        const max = Math.max(bgr[j], bgr[j + 1], bgr[j + 2]);
        const spread = 255 * (max - Math.min(bgr[j], bgr[j + 1], bgr[j + 2]));
        value[i] = max;
        // HSV 饱和度按 8 位整数量化，与截图识图使用的范围一致。
        if (max >= 110 && spread < 45.5 * max) gray[i] = max;
        if (max >= WHITE_MIN && spread < 35.5 * max) white[i] = 1;
    }
    return { white, gray, value };
}

function validDimensions(w, h) {
    return Number.isInteger(w) && w >= 3 && w <= DIGIT_W
        && Number.isInteger(h) && h >= 12 && h <= DIGIT_H;
}

function hasDarkBackground({ white, value }, x0, x1) {
    let dark = 0, background = 0;
    for (let y = 2; y <= 23; y++) {
        for (let x = x0 - 3; x < x1 + 3; x++) {
            const i = y * W + x;
            if (white[i]) continue;
            background++;
            if (value[i] <= DARK_MAX) dark++;
        }
    }
    return background > 0 && dark / background >= 0.35;
}

const isDigitGap = gap => gap >= 0 && gap <= MAX_DIGIT_GAP;

// 拉宽的胶囊在残笔远离主数字的一侧也有暗底，窄圆之外通常是物品图标。
function hasOuterDarkBackground({ value }, x0, x1, before) {
    const start = before ? Math.max(0, x0 - 4) : x1;
    const end = before ? x0 : Math.min(W, x1 + 4);
    let dark = 0;
    for (let y = CORE_TOP; y < CORE_BOTTOM; y++) {
        for (let x = start; x < end; x++) {
            if (value[y * W + x] <= DARK_MAX) dark++;
        }
    }
    return end > start && dark * 2 >= (end - start) * (CORE_BOTTOM - CORE_TOP);
}

// 无成段数字时只看实际角标核心，避开裁切框左侧的图标亮纹。
function hasBadgeCore({ white, value }) {
    const x0 = 13, x1 = 32;
    let whiteCount = 0, dark = 0;
    for (let y = CORE_TOP; y < CORE_BOTTOM; y++) {
        for (let x = x0; x < x1; x++) {
            const i = y * W + x;
            whiteCount += white[i];
            if (value[i] <= DARK_MAX) dark++;
        }
    }
    return whiteCount >= 14 && dark >= (x1 - x0) * (CORE_BOTTOM - CORE_TOP) * 0.35;
}

// 投影只使用亮白笔画；暗底门槛筛掉场景中偶然出现的亮字和线条。
function makeSegment(pixels, x0, x1) {
    const { white, gray } = pixels;
    let y0 = H, y1 = -1, whiteCount = 0;
    for (let y = 4; y <= 21; y++) {
        for (let x = x0; x < x1; x++) {
            if (!white[y * W + x]) continue;
            y0 = Math.min(y0, y);
            y1 = y;
            whiteCount++;
        }
    }
    const w = x1 - x0, h = y1 - y0 + 1;
    if (!validDimensions(w, h) || whiteCount < 12 || !hasDarkBackground(pixels, x0, x1)) return null;

    const centered = new Uint8Array(DIGIT_SIZE);
    const left = Math.floor((DIGIT_W - w) / 2), top = Math.floor((DIGIT_H - h) / 2);
    for (let y = 0; y < h; y++) {
        const source = (y0 + y) * W + x0;
        centered.set(gray.subarray(source, source + w), (top + y) * DIGIT_W + left);
    }
    return { x: x0, y: y0, w, h, gray: centered, whiteCount };
}

// 单段两侧只检查可能的相邻数位，跳过紧贴亮笔画的抗锯齿像素。
function hasFaintNeighbor(pixels, segment) {
    const { white, gray } = pixels;
    const top = Math.max(4, segment.y - 2);
    const bottom = Math.min(22, segment.y + segment.h + 2);
    const isFaint = i => gray[i] && gray[i] < WHITE_MIN && !white[i - 1] && !white[i + 1];
    for (let x = 4; x < 32; x++) {
        const before = isDigitGap(segment.x - (x + 2));
        if (!before && !isDigitGap(x - (segment.x + segment.w))) continue;
        let a = 0, b = 0, yMin = bottom, yMax = top - 1;
        for (let y = top; y < bottom; y++) {
            const i = y * W + x;
            const left = isFaint(i), right = isFaint(i + 1);
            if (left) a++;
            if (right) b++;
            if (left || right) {
                yMin = Math.min(yMin, y);
                yMax = y;
            }
        }
        if (a >= 2 && b >= 2 && a + b >= 10 && yMax - yMin + 1 >= 8
            && hasOuterDarkBackground(pixels, x, x + 2, before) && hasDarkBackground(pixels, x, x + 2)) return true;
    }
    return false;
}

// 从投影上边界外延伸、未进入字形中部的亮纹属于场景背景。
function isUpperEdgeStreak({ white }, { x0, x1 }, segment) {
    const middle = segment.y + Math.floor(segment.h / 2);
    let crossesEdge = false;
    for (let x = x0; x < x1; x++) {
        if (white[3 * W + x] && white[4 * W + x]) crossesEdge = true;
        for (let y = middle; y <= 21; y++) {
            if (white[y * W + x]) return false;
        }
    }
    return crossesEdge;
}

function isRejectedNeighbor(pixels, candidate, segment) {
    const { x0, x1 } = candidate;
    const before = isDigitGap(segment.x - x1);
    if (!before && !isDigitGap(x0 - (segment.x + segment.w))) return false;
    return !isUpperEdgeStreak(pixels, candidate, segment)
        && hasOuterDarkBackground(pixels, x0, x1, before) && hasDarkBackground(pixels, x0, x1);
}

function findSegments(pixels) {
    const cols = new Uint8Array(W);
    for (let y = 4; y <= 21; y++) {
        for (let x = 4; x <= 32; x++) {
            cols[x] += pixels.white[y * W + x];
        }
    }
    const segments = [];
    const rejected = [];
    const add = (x0, x1) => {
        const segment = makeSegment(pixels, x0, x1);
        if (segment) segments.push(segment);
        else rejected.push({ x0, x1 });
    };
    for (let x = 4; x <= 32;) {
        if (cols[x] < 2) {
            x++;
            continue;
        }
        const x0 = x;
        for (; x <= 32 && cols[x] >= 2; x++) {}
        if (x - x0 < 14) {
            add(x0, x);
            continue;
        }
        // 粘连时在中段最低投影处切开，同分优先取靠中心的位置。
        const center = (x0 + x) / 2;
        let cut = x0 + 4;
        for (let b = cut + 1; b <= x - 4; b++) {
            if (cols[b] < cols[cut] || (cols[b] === cols[cut] && Math.abs(b - center) < Math.abs(cut - center))) cut = b;
        }
        add(x0, cut);
        add(cut, x);
    }
    if (segments.length === 0) return { segments, partialReason: hasBadgeCore(pixels) ? "no_digit" : null };
    if (segments.length > 2) return { segments: [], partialReason: "too_many_segments" };
    if (segments.length === 2) {
        const [a, b] = segments;
        if (Math.abs(a.y - b.y) > 2 || Math.abs(a.h - b.h) > 2 || b.x - a.x - a.w > MAX_DIGIT_GAP) {
            return { segments: [], partialReason: "bad_layout" };
        }
    }
    if (rejected.some(candidate => segments.some(segment => isRejectedNeighbor(pixels, candidate, segment)))) {
        return { segments, partialReason: "rejected_neighbor" };
    }
    const faintNeighbor = segments.length === 1 && hasFaintNeighbor(pixels, segments[0]);
    return { segments, partialReason: faintNeighbor ? "faint_neighbor" : null };
}

// 两张灰字均以零作为背景，移动候选后按完整画布算零均值 NCC。
function matchShiftedDigit(gray, candidateGray) {
    let sumA = 0, sqA = 0;
    for (const a of gray) {
        sumA += a;
        sqA += a * a;
    }
    const varianceA = sqA - sumA * sumA / DIGIT_SIZE;
    if (varianceA <= 0) return 0;
    let best = -1;
    for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
            let sumB = 0, sqB = 0, dot = 0;
            for (let y = Math.max(0, dy); y < DIGIT_H + Math.min(0, dy); y++) {
                const rowA = y * DIGIT_W, rowB = (y - dy) * DIGIT_W - dx;
                for (let x = Math.max(0, dx); x < DIGIT_W + Math.min(0, dx); x++) {
                    const b = candidateGray[rowB + x];
                    sumB += b;
                    sqB += b * b;
                    dot += gray[rowA + x] * b;
                }
            }
            const varianceB = sqB - sumB * sumB / DIGIT_SIZE;
            if (varianceB <= 0) continue;
            best = Math.max(best, (dot - sumA * sumB / DIGIT_SIZE) / Math.sqrt(varianceA * varianceB));
        }
    }
    return Math.min(1, best);
}

function shiftHalf(gray, axis) {
    const out = new Uint8Array(DIGIT_SIZE);
    for (let y = 0; y < DIGIT_H; y++) {
        const row = y * DIGIT_W;
        for (let x = 0; x < DIGIT_W; x++) {
            const i = row + x;
            const neighbor = axis === "y" ? (y > 0 ? gray[i - DIGIT_W] : 0) : (x > 0 ? gray[i - 1] : 0);
            out[i] = (gray[i] + neighbor + 1) >> 1;
        }
    }
    return out;
}

// 列表滚动或双位居中会带来 0.5px 亚像素抗锯齿偏移；整像素未达 0.98 时补测半像素相位。
export function matchStackDigit(gray, candidateGray) {
    let best = matchShiftedDigit(gray, candidateGray);
    if (best >= 0.98) return best;
    const ay = shiftHalf(gray, "y"), by = shiftHalf(candidateGray, "y");
    const ax = shiftHalf(gray, "x"), bx = shiftHalf(candidateGray, "x");
    return Math.max(
        best,
        matchShiftedDigit(gray, by),
        matchShiftedDigit(ay, candidateGray),
        matchShiftedDigit(gray, bx),
        matchShiftedDigit(ax, candidateGray),
        matchShiftedDigit(ay, bx),
        matchShiftedDigit(ax, by),
    );
}

export function readStackBadge(bgr, templates = []) {
    const { segments, partialReason } = bgr?.length === W * H * 3
        ? findSegments(analyzePixels(bgr)) : { segments: [], partialReason: null };
    for (const segment of segments) {
        let best = null, score = -Infinity;
        for (const candidate of templates) {
            if (Math.abs(candidate.w - segment.w) > 2) continue;
            const current = matchStackDigit(segment.gray, candidate.gray);
            if (current <= score) continue;
            best = candidate.digit;
            score = current;
        }
        segment.digit = score >= MATCH_THRESHOLD ? best : null;
        segment.score = Number.isFinite(score) ? score : 0;
    }
    const digits = segments.map(segment => segment.digit);
    const scores = segments.map(segment => segment.score);
    const partial = partialReason !== null;
    const hasBadge = partial || digits.length > 0;
    const qty = Number(digits.join(""));
    let uncertainReason = partialReason;
    if (!partial && hasBadge) {
        if (digits.includes(null)) uncertainReason = "unmatched_digit";
        else if (digits[0] === 0 || qty < 2 || qty > 99) uncertainReason = "invalid_qty";
    }
    const uncertain = uncertainReason !== null;
    return { hasBadge, qty: hasBadge && !uncertain ? qty : 1, uncertain, uncertainReason, partial, digits, scores, segments };
}

export function decodeStackDigitShape(record) {
    if (!validDimensions(record?.w, record?.h) || typeof record.g !== "string" || record.g.length !== 256) return null;
    try {
        const gray = decodeBase64(record.g);
        return gray.length === DIGIT_SIZE && gray.some(value => value !== gray[0]) ? gray : null;
    } catch { return null; }
}

export function parseStackDigitTemplates(source) {
    const parsed = typeof source === "string" ? JSON.parse(source) : source;
    if (parsed?.version !== 1 || !Array.isArray(parsed.templates)) throw new Error("数字模板格式无效");
    const templates = [];
    for (const record of parsed.templates) {
        if (!Number.isInteger(record?.digit) || record.digit < 0 || record.digit > 9) continue;
        const gray = decodeStackDigitShape(record);
        if (gray) templates.push({ digit: record.digit, w: record.w, h: record.h, gray });
    }
    return templates;
}

export function createStackBadgeReader({ file }) {
    const templates = parseStackDigitTemplates(file.readTextSync("assets/stack-digits.json"));
    return { read: bgr => readStackBadge(bgr, templates) };
}
