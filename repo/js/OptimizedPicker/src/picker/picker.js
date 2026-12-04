import { createAtlasMatcher } from "./atlas-matcher.js";
import { parseConfig } from "./config.js";
import { createPickFilter } from "./filter.js";
import { createFrameReader } from "./frame.js";
import { createListSweep } from "./list-sweep.js";
import { createRunStats } from "./metrics.js";
import { using } from "./native.js";
import { createOcrFallback, formatSeedLogName, normalizeText, seedSuffixFor } from "./ocr-fallback.js";
import { createStackBadgeReader } from "./stack-badge.js";
import { createTemplateLearner } from "./template-learner.js";

const ITEM_STEP_Y = 72;
const LIST_TOP_Y = 340;
const LIST_BOTTOM_ROW_Y = 675;
const MAX_VISIBLE_ROWS = 5;
const DRY_RUN_LOG_INTERVAL_MS = 1000;
const MISSING_F_DELAY_MS = 250;
const LONG_LIST_RECENCY_MS = 1500;

export function createFadeGuard(graceFrames, now) {
    let row;
    let count = 0;
    let since = 0;
    return {
        reset() { row = null; },
        wait(f, accepted, tolerance) {
            if (!row || Math.abs(f.y - row.y) >= tolerance || Math.abs(f.x - row.x) >= tolerance) {
                row = f;
                count = 0;
                since = now();
            }
            count++;
            return !accepted && graceFrames > 0 && (count <= graceFrames || now() - since < 260);
        },
    };
}

function rowAt(f, s, k) {
    const y = f.y + Math.sign(k) * s(ITEM_STEP_Y * Math.abs(k));
    return y < s(LIST_TOP_Y) || y > s(LIST_BOTTOM_ROW_Y) ? null : { ...f, y };
}

export function* probeAdjacentRows(f, s, preferredDir = 0) {
    const direction = preferredDir || 1;
    for (const k of [direction, -direction]) {
        const row = rowAt(f, s, k);
        if (row) yield { k, row };
    }
}

export function isShortInteractionMenu(visibleCount, hasItemRow, scrollbar) {
    return visibleCount >= 2 && visibleCount < MAX_VISIBLE_ROWS && !hasItemRow && !scrollbar.present;
}

function* neighborRows(images, frame, f, s, direction) {
    for (let k = 1; k < MAX_VISIBLE_ROWS; k++) {
        const row = rowAt(f, s, direction * k);
        if (!row || !images.hasRowPill(frame, row)) break;
        yield { k: direction * k, row };
    }
}

// 已有滚动方向时优先沿该方向从近到远找，否则先查最近的行。
export function readVisibleRows(images, frame, f, s, { preferredDir = 0, multiRowList = images.hasScrollIcon(frame) || images.isOffCenterF(f) } = {}) {
    if (!multiRowList) return [];
    const direction = preferredDir || 1;
    const rows = [...neighborRows(images, frame, f, s, direction), ...neighborRows(images, frame, f, s, -direction)];
    return preferredDir ? rows : rows.sort((a, b) => Math.abs(a.k) - Math.abs(b.k));
}

export function createOptimizedPicker(config, hooks) {
    const cfg = parseConfig(config);
    const { runtime, now = Date.now, checkCancelled = () => {}, onPick, onScheme, onOcr } = hooks;
    const { captureGameRegion, keyPress, verticalScroll, sleep, log } = runtime;
    const stats = createRunStats();
    const images = createFrameReader(runtime, checkCancelled);
    const fade = createFadeGuard(cfg.fadeInGraceFrames, now);
    const sweep = createListSweep(now, 500);
    const recovery = createListSweep(now, 1500);
    const canScroll = cfg.enableScroll && !cfg.dryRun;
    let preferredDir = 0;
    let lastPickAt = -Infinity;
    let lastLongListAt = -Infinity;
    let missingFSince = 0;
    let missingFFrames = 0;
    let stableFFrames = 0;
    let matcher, ocr, filter, learner, stack, investigateTemplate;
    let closed = false;
    let busy = false;
    let lastSkip = -Infinity;
    let lastDryPickName;
    let lastDryPickLog = -Infinity;

    function checkActive() {
        if (closed) throw new Error("拾取器已关闭");
        checkCancelled();
    }

    function close() {
        if (closed) return;
        closed = true;
        try { images.close(); } finally {
            try { ocr?.close(); } finally {
                try { learner?.close(); } finally { matcher?.close(); }
            }
        }
    }

    try {
        matcher = createAtlasMatcher(runtime, now, checkCancelled);
        const knownItems = JSON.parse(runtime.file.readTextSync("assets/known-items.json"));
        filter = createPickFilter({ ...cfg, knownItems, templateNames: matcher.templateNames });
        if (filter.allowsInvestigate) investigateTemplate = matcher.findTemplate("调查", "白");
        stack = createStackBadgeReader(runtime);
        if (cfg.enableOcrFallback) ocr = createOcrFallback(runtime, {
            now, checkCancelled, allowRawOcrRetry: cfg.allowRawOcrRetry,
        });
        if (ocr && cfg.enableAutoLearn) learner = createTemplateLearner(runtime, matcher, cfg.autoLearnPolicy, stats.learn);
    } catch (error) {
        close();
        throw error;
    }

    function paddedText(frame, f, action) {
        const rect = images.textRectPadded(f, 140, 2);
        if (!rect) return null;
        const { padLeft, padRight } = rect;
        return images.withText(frame, rect, 140 + padLeft + padRight, bgr => action(bgr, padLeft, padRight));
    }

    function match(frame, f, mode = "normal") {
        checkCancelled();
        const ret = images.withText(frame, images.textRect(f, 140), 140, bgr => {
            if (mode === "hand") return matcher.matchHandBgr(bgr, cfg.matchThreshold);
            if (mode === "settings") return matcher.matchSettingsBgr(bgr, cfg.matchThreshold);
            return matcher.matchBgr(bgr, cfg.matchThreshold, action => paddedText(frame, f, action));
        });
        stats.scheme(ret);
        if (ret) onScheme?.(ret);
        return ret;
    }

    function matchHand(frame, f) {
        const item = fromTemplate(match(frame, f, "hand"));
        return item ? { ...item, whiteHand: true } : null;
    }

    function matchSettings(frame, f) {
        const item = fromTemplate(match(frame, f, "settings"));
        return item ? { ...item, whiteSettings: true } : null;
    }

    function recognizeOcr(frame, f, scheme, leftIcon) {
        const rect = images.textRect(f, 280);
        return images.withText(frame, rect, 280, bgr => {
            const result = ocr.run(frame, rect, bgr, scheme);
            stats.ocr(result);
            onOcr?.(result);
            return result.name ? { ...result, source: "ocr", leftIcon } : null;
        });
    }

    function fromTemplate(result) {
        if (!result?.accepted) return null;
        const template = result.top1;
        const { name, itemName } = template;
        const { isSeed } = result;
        return { template, name, itemName, isSeed, source: "template",
            logName: isSeed ? formatSeedLogName(name) : name, seedSuffix: isSeed ? seedSuffixFor(name) : null };
    }

    function confirmTemplate(frame, f, template, isSeed) {
        return images.withText(frame, images.textRect(f, 140), 140,
            bgr => matcher.confirmBgr(bgr, template, isSeed, cfg.matchThreshold, action => paddedText(frame, f, action)));
    }

    function investigate(frame, f) {
        return confirmTemplate(frame, f, investigateTemplate, false)
            ? fromTemplate({ accepted: true, top1: investigateTemplate, isSeed: false }) : null;
    }

    function decide(item) {
        if (!item) return { allowed: false, reason: "unknown" };
        if (filter.allowsInvestigate && normalizeText(item.name) === "调查"
            && (!investigateTemplate || item.template !== investigateTemplate)) {
            return { allowed: false, reason: "investigate_unconfirmed" };
        }
        return filter(item);
    }

    function scan(frame, row, leftIcon) {
        let item;
        if (leftIcon !== "monochrome_ui") item = fromTemplate(match(frame, row));
        else {
            const whiteIcon = images.whiteIconKind(frame, row);
            if (whiteIcon === "hand") item = matchHand(frame, row);
            else if (whiteIcon === "settings") item = matchSettings(frame, row);
            else if (whiteIcon === "investigate" && investigateTemplate) item = investigate(frame, row);
        }
        return decide(item).allowed ? item : null;
    }

    // 低饱和材料也会堆叠，单色交互始终按一件处理。
    function withQuantity(frame, row, item, leftIcon) {
        const bgr = leftIcon !== "monochrome_ui" ? images.readStackBadgeBgr(frame, row) : null;
        const badge = bgr ? stack.read(bgr) : null;
        return { ...item, qty: badge?.qty ?? 1, qtyUncertain: badge?.uncertain === true,
            qtyUncertainReason: badge?.uncertain ? badge.uncertainReason : null };
    }

    function queue(frame, f, s, item) {
        const items = [item];
        if (!cfg.enableRepeatF || cfg.dryRun || cfg.repeatFIntervalMs <= 0 || item.source !== "template"
            || item.qty !== 1 || item.qtyUncertain) return items;
        for (const { row } of neighborRows(images, frame, f, s, 1)) {
            const leftIcon = images.classifyLeftIcon(frame, row);
            const next = scan(frame, row, leftIcon);
            if (!next) break;
            const quantified = withQuantity(frame, row, next, leftIcon);
            if (quantified.qty !== 1 || quantified.qtyUncertain) break;
            items.push(quantified);
        }
        return items;
    }

    function confirmItem(frame, f, item, leftIcon) {
        if (item.whiteHand) {
            return leftIcon === "monochrome_ui" && images.whiteIconKind(frame, f) === "hand"
                && confirmTemplate(frame, f, item.template, false) ? item : null;
        }
        if (item.whiteSettings) {
            return leftIcon === "monochrome_ui" && images.whiteIconKind(frame, f) === "settings"
                && confirmTemplate(frame, f, item.template, false) ? item : null;
        }
        const wasInvestigate = Boolean(investigateTemplate && item.template === investigateTemplate);
        if (leftIcon === "monochrome_ui" || wasInvestigate) {
            return wasInvestigate && leftIcon === "monochrome_ui"
                && images.whiteIconKind(frame, f) === "investigate" && investigate(frame, f);
        }
        if (item.source === "template") {
            return confirmTemplate(frame, f, item.template, item.isSeed) ? item : null;
        }
        const scheme = match(frame, f);
        const current = fromTemplate(scheme) ?? recognizeOcr(frame, f, scheme, leftIcon);
        return current && normalizeText(current.name) === normalizeText(item.name) && current.isSeed === item.isSeed
            && filter({ ...item, leftIcon }).allowed ? { ...item, leftIcon } : null;
    }

    function lookAhead(frame, f, list, decision, item, leftIcon) {
        const skipped = { status: "skipped", reason: decision.reason, name: item?.name ?? "" };
        if (!canScroll) return skipped;
        if (!list) return { ...skipped, visibleCount: 1 };
        const { rows, scale, s } = list;
        const visibleCount = 1 + rows.length;
        let hasItemRow = leftIcon !== "monochrome_ui";
        // 已有独立多行证据时，漏掉行底也要探测相邻槽位，再交给扫掠。
        const candidates = rows.length ? rows : probeAdjacentRows(f, s, preferredDir);
        for (const { row, k } of candidates) {
            const rowIcon = images.classifyLeftIcon(frame, row);
            hasItemRow ||= rowIcon !== "monochrome_ui";
            const next = scan(frame, row, rowIcon);
            if (next) {
                sweep.reset();
                return { ...skipped, status: "scroll", delta: Math.sign(k), visibleCount };
            }
        }
        const scrollbar = list.scrollbar ?? images.readScrollbar(frame);
        // 滚动条用于提示起始方向，短纯交互菜单才用它判断是否需要扫掠。
        if (isShortInteractionMenu(visibleCount, hasItemRow, scrollbar)) {
            sweep.reset();
            return { ...skipped, visibleCount };
        }
        const step = sweep.next(f.y, images.captureListThumb(frame, f), scale, scrollbar, preferredDir);
        return step ? { ...skipped, ...step, status: "scroll", visibleCount } : { ...skipped, visibleCount };
    }

    function resetList() {
        preferredDir = 0;
        lastLongListAt = -Infinity;
        missingFFrames = stableFFrames = 0;
        sweep.reset();
        recovery.reset();
    }

    function plan(frame, confirm) {
        const { s, scale } = images.setup(frame);
        const f = images.findF(frame);
        const hasScrollIcon = canScroll && images.hasScrollIcon(frame);
        if (!f && !hasScrollIcon) {
            fade.reset();
            resetList();
            return { status: "idle" };
        }
        const gate = images.gate(frame);
        if (gate) {
            fade.reset();
            resetList();
            return { status: "blocked_gate", reason: gate };
        }
        if (!f) {
            fade.reset();
            stableFFrames = 0;
            const time = now();
            if (missingFFrames++ === 0) {
                missingFSince = time;
                sweep.reset();
            }
            const scrollbar = images.readScrollbar(frame);
            if (scrollbar.present) lastLongListAt = time;
            if (confirm || missingFFrames < 2 || time - Math.max(lastPickAt, missingFSince) < MISSING_F_DELAY_MS
                || time - lastLongListAt > LONG_LIST_RECENCY_MS) return { status: "idle" };
            const step = recovery.next(null, images.captureListThumb(frame, null), scale, scrollbar, preferredDir);
            return step ? { ...step, status: "scroll", recovery: true } : { status: "idle" };
        }

        // F 闪现打断缺失计时，连续两帧稳定后才释放恢复扫掠的进度。
        missingFFrames = 0;
        if (images.isTransitionF(f)) {
            stableFFrames = 0;
            return { status: "fade_wait" };
        }
        if (stableFFrames < 2 && ++stableFFrames === 2) recovery.reset();
        const multiRowList = canScroll && (hasScrollIcon || images.isOffCenterF(f));
        let list = null;
        if (multiRowList) {
            const rows = readVisibleRows(images, frame, f, s, { preferredDir, multiRowList });
            const full = rows.length + 1 >= MAX_VISIBLE_ROWS;
            const scrollbar = full ? null : images.readScrollbar(frame);
            if (full || scrollbar.present) lastLongListAt = now();
            list = { rows, scale, s, scrollbar };
        } else {
            preferredDir = 0;
            sweep.reset();
            if (stableFFrames === 2) lastLongListAt = -Infinity;
        }

        const tolerance = Math.max(3, s(18));
        const leftIcon = images.classifyLeftIcon(frame, f);
        const ready = item => ({ status: "ready", items: queue(frame, f, s, withQuantity(frame, f, item, leftIcon)) });
        if (confirm) {
            const { item, row } = confirm;
            if (Math.abs(row.y - f.y) >= tolerance || Math.abs(row.x - f.x) >= tolerance) return { status: "changed" };
            const current = confirmItem(frame, f, item, leftIcon);
            return current ? ready(current) : { status: "changed" };
        }

        if (leftIcon === "monochrome_ui") {
            const whiteIcon = images.whiteIconKind(frame, f);
            if (whiteIcon === "hand" || whiteIcon === "settings") {
                fade.reset();
                const item = whiteIcon === "hand" ? matchHand(frame, f) : matchSettings(frame, f);
                const decision = item ? decide(item) : { reason: "monochrome_ui" };
                if (decision.allowed) return cfg.confirmIntervalMs > 0 ? { status: "confirm", item, row: f } : ready(item);
                return lookAhead(frame, f, list, decision, item, leftIcon);
            }
            if (whiteIcon === "investigate" && investigateTemplate) {
                const item = investigate(frame, f);
                if (item) return cfg.confirmIntervalMs > 0 ? { status: "confirm", item, row: f } : ready(item);
                if (fade.wait(f, false, tolerance)) return { status: "fade_wait" };
            } else {
                fade.reset();
            }
            return lookAhead(frame, f, list, { reason: "monochrome_ui" }, undefined, leftIcon);
        }
        const scheme = match(frame, f);
        let item = fromTemplate(scheme);
        if (fade.wait(f, Boolean(item), tolerance)) return { status: "fade_wait" };
        if (!item && ocr) item = recognizeOcr(frame, f, scheme, leftIcon);
        let decision = decide(item);
        if (item?.source === "ocr" && decision.reason !== "investigate_unconfirmed") {
            const learning = learner?.consider(item, scheme, decision);
            if (learning === "waiting") return { status: "learn_wait", name: item.name };
            if (learning === "learned") decision = decide(item);
        }
        if (decision.allowed) {
            if (cfg.confirmIntervalMs > 0) return { status: "confirm", item, row: f };
            return ready(item);
        }
        return lookAhead(frame, f, list, decision, item, leftIcon);
    }

    function capture(confirm) {
        checkActive();
        return using(captureGameRegion(), frame => {
            if (!frame) throw new Error("宿主未返回游戏截图");
            return plan(frame, confirm);
        });
    }

    function navPosition() {
        try {
            const snapshot = runtime.genshin?.getLastNavPosition?.(0);
            if (!snapshot) return null;
            const x = snapshot.x ?? snapshot.X;
            const y = snapshot.y ?? snapshot.Y;
            if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
            const timestamp = snapshot.timestampUtcMs ?? snapshot.TimestampUtcMs;
            return { x, y, mapName: snapshot.mapName ?? snapshot.MapName ?? null,
                timestampUtcMs: timestamp == null ? null : Number(timestamp) };
        } catch {
            return null;
        }
    }

    async function pick(items) {
        for (let i = 0; i < items.length; i++) {
            checkActive();
            const item = items[i];
            let position = null;
            if (cfg.dryRun) {
                const time = now();
                if (item.logName !== lastDryPickName || time - lastDryPickLog >= DRY_RUN_LOG_INTERVAL_MS) {
                    log.info("[演练] 交互或拾取：{Text}", item.logName);
                    lastDryPickName = item.logName;
                    lastDryPickLog = time;
                }
            } else {
                keyPress(cfg.pickKey);
                lastPickAt = now();
                missingFFrames = stableFFrames = 0;
                sweep.reset();
                recovery.reset();
                fade.reset();
                for (let n = 0; n < item.qty; n++) log.info("交互或拾取：{Text}", item.logName);
                position = navPosition();
            }
            const { template, ...event } = item;
            const picked = { ...event, dryRun: cfg.dryRun, position };
            stats.pick(picked);
            onPick?.(picked);
            if (!cfg.dryRun) await sleep(i + 1 < items.length ? cfg.repeatFIntervalMs : cfg.interactionDelayMs);
        }
    }

    async function scroll({ delta, retry }) {
        checkActive();
        const direction = Math.sign(delta);
        verticalScroll(-direction);
        preferredDir = direction;
        fade.reset();
        stats.scroll();
        await sleep(Math.max(cfg.scrollAfterIntervalMs, retry ? 120 : 0));
        return 1;
    }

    async function tick() {
        if (closed || busy) throw new Error("拾取器已关闭或正在处理截图");
        busy = true;
        try {
            let result = capture();
            if (result.status !== "learn_wait") learner?.reset();
            if (result.status === "confirm") {
                const before = result;
                await sleep(cfg.confirmIntervalMs);
                result = capture(before);
                if (result.status !== "ready" && result.status !== "blocked_gate" && result.status !== "fade_wait") {
                    result = { status: "confirm_changed", reason: "confirm_changed", name: before.item.name };
                }
            }
            checkCancelled();
            if (result.reason && now() - lastSkip >= 1500) {
                lastSkip = now();
                log.info("跳过 {Target}（{Reason}）", result.name || "当前行", result.reason);
            }
            if (result.status === "ready") {
                result.status = cfg.dryRun ? "dry_pick" : "picked";
                stats.frame(result);
                await pick(result.items);
            } else {
                stats.frame(result);
                if (result.status === "scroll") result.steps = await scroll(result);
            }
            return result;
        } catch (error) {
            learner?.reset();
            throw error;
        } finally {
            busy = false;
        }
    }

    return { tick, close, startup: matcher.timings, progress: stats.progress, report: stats.finish };
}
