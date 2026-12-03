export function formatReport({ status, elapsedMs, startup, totals }) {
    const ms = value => Number.isFinite(value) ? value.toFixed(2) : "—";
    const picks = new Map();
    for (const { logName, dryRun, count } of totals.picks) {
        const label = `${dryRun ? "[演练] " : ""}${logName}`;
        picks.set(label, (picks.get(label) ?? 0) + count);
    }
    const lines = [
        "纯JS优化拾取器",
        `状态 ${status} | 运行 ${(elapsedMs / 1000).toFixed(1)} 秒`,
        `启动图集 ${ms(startup?.atlasMs)} ms | OpenCV 预热 ${ms(startup?.warmupMs)} ms | 匹配器初始化 ${ms(startup?.totalMs)} ms`,
        `扫帧 ${totals.frameCount} | 按 F ${totals.pickCount} | 物品 ${totals.itemCount} 件 | 演练 ${totals.dryCount} | 坐标 ${totals.coordinateCount} | 滚轮 ${totals.scrollSteps}`,
        `方案 A 首次 ${ms(totals.firstSchemeMs)} ms | 稳态 P50/P95 ${ms(totals.scheme.p50Ms)}/${ms(totals.scheme.p95Ms)} ms`,
        `OCR ${totals.ocr.total.count} 次 | 总耗时 P50/P95 ${ms(totals.ocr.total.p50Ms)}/${ms(totals.ocr.total.p95Ms)} ms`,
        "", `自动学习模板 ${totals.learnedCount} 条`,
        ...totals.learnedTemplates.map(({ name, color, w }) => `${name}（${color}/${w}px）`),
        "", "拾取记录", ...Array.from(picks, ([label, count]) => `${label} × ${count}`),
        "", "跳过记录", ...totals.skips.map(item => `${item.reason} ${item.name} × ${item.count}`), "",
    ];
    if (totals.qtyUncertainCount > 0) {
        lines.push("", "数量未确认记录", ...(totals.qtyUncertainItems ?? []).map(({ logName, reason, count }) =>
            `${logName} × ${count}（${reason ?? "未知原因"}）`), "");
    }
    return lines.join("\n");
}
