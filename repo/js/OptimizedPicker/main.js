import { parseConfig } from "./src/picker/config.js";
import { createRunStats } from "./src/picker/metrics.js";
import { createOptimizedPicker } from "./src/picker/picker.js";
import { formatReport } from "./src/stats.js";

async function main() {
    const cfg = parseConfig(typeof settings === "undefined" ? {} : settings ?? {});
    const token = dispatcher.getLinkedCancellationToken();
    const cancelled = () => (token.isCancellationRequested ?? token.IsCancellationRequested) === true;
    const checkCancelled = () => {
        if (cancelled()) throw new Error("拾取已取消");
    };
    const oc = OpenCvSharp.OpenCvSharp ?? OpenCvSharp;
    const cv = oc.Cv2;
    const origin = Number(cv.GetTickCount());
    const hz = Number(cv.GetTickFrequency());
    const now = () => (Number(cv.GetTickCount()) - origin) * 1000 / hz;
    const runtime = {
        oc, Mat, host, file, log, ImageRegion, RecognitionObject,
        captureGameRegion, keyPress, verticalScroll, sleep, genshin,
    };
    const startedUtc = new Date().toISOString();
    let started = now();
    let status = "completed";
    let errorText = null;
    let picker;
    try {
        checkCancelled();
        picker = createOptimizedPicker(cfg, { runtime, now, checkCancelled });
        started = now();
        const deadline = cfg.durationSeconds ? started + cfg.durationSeconds * 1000 : Infinity;
        const milestones = [15, 10, 5].filter(seconds => seconds < cfg.durationSeconds);
        log.info("纯JS优化拾取器开始运行，图集 {AtlasMs} ms", picker.startup.atlasMs.toFixed(2));
        for (let t = now(); !cancelled() && t < deadline; t = now()) {
            const step = await picker.tick();
            const remaining = deadline - now();
            if (remaining > 0 && remaining <= milestones[0] * 1000) {
                while (milestones.length && remaining <= milestones[0] * 1000) milestones.shift();
                const p = picker.progress();
                log.info("剩余 {Seconds}s | 扫描 {Frames} 帧 | 按 F {Picks} 次 | 方案 A 平均 {SchemeMs} ms",
                    Math.ceil(remaining / 1000), p.frameCount, p.pickCount, p.schemeMeanMs?.toFixed(2) ?? "—");
            }
            // 成功拾取与滚轮已在 tick 内等待，淡入期间更快复查下一帧。
            const interval = step?.status === "picked" || step?.status === "scroll" ? 0
                : step?.status === "fade_wait" ? Math.min(cfg.frameIntervalMs, 8) : cfg.frameIntervalMs;
            const waitMs = Math.min(interval, Math.floor(remaining));
            if (!cancelled() && waitMs > 0) await sleep(waitMs);
        }
        if (cancelled()) status = "cancelled";
    } catch (error) {
        status = cancelled() ? "cancelled" : "failed";
        if (status === "failed") errorText = String(error?.message ?? error);
    } finally {
        try { picker?.close(); } catch (error) {
            status = "failed";
            errorText ??= String(error?.message ?? error);
        }
        const totals = picker?.report() ?? createRunStats().finish();
        const result = { status, error: errorText, startedUtc, elapsedMs: now() - started,
            config: cfg, startup: picker?.startup ?? null, totals };
        // TODO(TeyvatLogistics)：以下报告（含 qtyUncertain 明细）仅供独立调试和测速。
        // 接入调度后必须关闭 summary.txt、results.json 输出，仅复用 createOptimizedPicker 与内存回调 onPick。
        if (cfg.saveReport) {
            for (const [path, content] of [["summary.txt", formatReport(result)],
                ["results.json", JSON.stringify(result, null, 2)]]) {
                try {
                    if (file.writeTextSync(path, content) === false) throw new Error("宿主返回写入失败");
                } catch (error) {
                    log.error("保存报告 {Path} 失败，{Error}", path, String(error?.message ?? error));
                }
            }
        }
        if (errorText) log.error("拾取器运行失败，{Error}", errorText);
        else log.info("拾取器 {Status}，扫描 {Frames} 帧，按 F {Picks} 次", status, totals.frameCount, totals.pickCount);
    }
}

main();
