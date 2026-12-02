function distribution(values) {
    const sorted = values.slice().sort((a, b) => a - b);
    const quantile = p => {
        if (!sorted.length) return null;
        const x = (sorted.length - 1) * p;
        const i = Math.floor(x);
        return sorted[i] + (sorted[Math.ceil(x)] - sorted[i]) * (x - i);
    };
    const meanMs = values.length ? values.reduce((sum, n) => sum + n, 0) / values.length : null;
    return { count: values.length, meanMs, p50Ms: quantile(0.5), p95Ms: quantile(0.95), maxMs: sorted[sorted.length - 1] ?? null };
}

export function createRunStats() {
    const frames = new Map();
    const picks = new Map();
    const skips = new Map();
    const qtyUncertainItems = new Map();
    const learnedTemplates = [];
    const schemeMs = [];
    const ocrMs = { total: [], prep: [], clean: [], raw: [] };
    let frameCount = 0;
    let pickCount = 0;
    let itemCount = 0;
    let qtyUncertainCount = 0;
    let dryCount = 0;
    let coordinateCount = 0;
    let scrollSteps = 0;
    let schemeSum = 0;

    function frame(result) {
        frameCount++;
        frames.set(result.status, (frames.get(result.status) ?? 0) + 1);
        if (result.reason) {
            const name = result.name ?? "";
            const key = JSON.stringify([result.reason, name]);
            if (!skips.has(key)) skips.set(key, { reason: result.reason, name, count: 0 });
            skips.get(key).count++;
        }
    }

    function pick(event) {
        const qty = event.qty ?? 1;
        if (event.dryRun) dryCount++;
        else {
            pickCount++;
            itemCount += qty;
            if (event.qtyUncertain) {
                qtyUncertainCount++;
                const { name, logName } = event;
                const reason = event.qtyUncertainReason ?? null;
                const key = JSON.stringify([logName, reason]);
                if (!qtyUncertainItems.has(key)) qtyUncertainItems.set(key, { name, logName, reason, count: 0 });
                qtyUncertainItems.get(key).count++;
            }
        }
        const key = JSON.stringify([event.logName, event.source, event.isSeed, event.dryRun]);
        if (!picks.has(key)) picks.set(key, {
            name: event.name, itemName: event.itemName, logName: event.logName, source: event.source,
            isSeed: event.isSeed, seedSuffix: event.seedSuffix, dryRun: event.dryRun, count: 0, positions: [],
        });
        const entry = picks.get(key);
        entry.count += qty;
        if (event.position) {
            coordinateCount++;
            entry.positions.push(event.position);
        }
    }

    function scheme(result) {
        const ms = result?.times?.schemeATotalMs;
        if (Number.isFinite(ms)) {
            schemeMs.push(ms);
            schemeSum += ms;
        }
    }

    function ocr(result) {
        for (const [key, ms] of Object.entries({
            total: result.totalMs, prep: result.prepMs, clean: result.cleanMs, raw: result.rawMs,
        })) {
            if (Number.isFinite(ms)) ocrMs[key].push(ms);
        }
    }

    const progress = () => ({ frameCount, pickCount, itemCount, dryCount,
        schemeMeanMs: schemeMs.length ? schemeSum / schemeMs.length : null });
    return {
        frame, pick, scheme, ocr, learn: template => learnedTemplates.push(template),
        scroll: () => { scrollSteps++; }, progress,
        // TODO(TeyvatLogistics)：summary.txt、results.json（含 qtyUncertain 明细）仅供独立调试和测速。
        // 接入调度后必须关闭这些文件输出，仅复用 createOptimizedPicker 与内存回调 onPick。
        finish: () => ({
            ...progress(), qtyUncertainCount, coordinateCount, scrollSteps, frames: Object.fromEntries(frames),
            qtyUncertainItems: Array.from(qtyUncertainItems.values()),
            picks: Array.from(picks.values()), skips: Array.from(skips.values()),
            learnedCount: learnedTemplates.length, learnedTemplates: learnedTemplates.slice(),
            scheme: distribution(schemeMs.slice(1)), firstSchemeMs: schemeMs[0] ?? null,
            ocr: Object.fromEntries(Object.entries(ocrMs).map(([key, values]) => [key, distribution(values)])),
        }),
    };
}
