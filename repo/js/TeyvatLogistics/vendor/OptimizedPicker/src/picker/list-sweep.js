const THUMB_SIZE = 24 * 24;
const MAX_STEPS_PER_DIRECTION = 24;

function thumbNcc(a, b) {
    if (a?.length !== THUMB_SIZE || b?.length !== THUMB_SIZE) return null;
    let sumA = 0, sumB = 0, squareA = 0, squareB = 0, product = 0;
    for (let i = 0; i < THUMB_SIZE; i++) {
        const x = a[i], y = b[i];
        sumA += x;
        sumB += y;
        squareA += x * x;
        squareB += y * y;
        product += x * y;
    }
    const varianceA = THUMB_SIZE * squareA - sumA * sumA;
    const varianceB = THUMB_SIZE * squareB - sumB * sumB;
    if (!varianceA || !varianceB) return varianceA === varianceB && sumA === sumB ? 1 : 0;
    return (THUMB_SIZE * product - sumA * sumB) / Math.sqrt(varianceA * varianceB);
}

function thumbDisplacement(a, b) {
    if (!a?.present || !b?.present || !Number.isFinite(a.thumbTop) || !Number.isFinite(a.thumbBottom)
        || !Number.isFinite(b.thumbTop) || !Number.isFinite(b.thumbBottom)) return null;
    return Math.abs((a.thumbTop + a.thumbBottom) - (b.thumbTop + b.thumbBottom)) / 2;
}

export function createListSweep(now = Date.now, cooldownMs = 500) {
    let direction, reversed, steps, retrying, previous, cooldownUntil;

    function reset() {
        direction = 0;
        reversed = false;
        steps = 0;
        retrying = false;
        previous = null;
        cooldownUntil = null;
    }

    function next(fY, thumb, scale, scrollbar, preferredDir = 0) {
        let displacement = thumbDisplacement(previous?.scrollbar, scrollbar);
        let ncc = displacement === null ? thumbNcc(previous?.thumb, thumb) : null;
        if (cooldownUntil !== null) {
            const changed = displacement === null ? ncc !== null && ncc < 0.94 : displacement >= 4;
            if (now() < cooldownUntil && !changed) return null;
            reset();
            displacement = null;
            ncc = null;
        }
        if (!direction) direction = preferredDir || (scrollbar?.atBottomHint ? -1 : 1);

        // 滑块位置可读时，列表亮度变化不作为滚动证据。
        const bothMissingY = previous !== null && previous.fY === null && fY === null;
        const fDisplacement = Number.isFinite(previous?.fY) && Number.isFinite(fY)
            ? Math.abs(fY - previous.fY) : NaN;
        const thumbStationary = displacement === null ? ncc !== null && ncc >= 0.96 : displacement < 4;
        const stalled = (bothMissingY || fDisplacement < 18 * scale) && thumbStationary;
        previous = { fY, thumb, scrollbar };

        // 方向步数上限也结束本段扫掠，实际边缘由连续两次停滞确认。
        let retry = stalled;
        if (steps >= MAX_STEPS_PER_DIRECTION || (stalled && retrying)) {
            if (reversed) {
                cooldownUntil = now() + cooldownMs;
                return null;
            }
            direction = -direction;
            reversed = true;
            steps = 0;
            retry = false;
        }
        retrying = retry;
        steps++;
        return { delta: direction, retry };
    }

    reset();
    return { reset, next, get active() { return direction !== 0; } };
}
