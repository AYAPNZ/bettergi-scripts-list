import { createOptimizedPicker } from "../../vendor/OptimizedPicker/src/picker/picker.js";
import { parseConfig } from "../../vendor/OptimizedPicker/src/picker/config.js";

// 只重映射学习模板，其他文件调用保持原路径及宿主接收者。
export function createPickerFileProxy(file) {
    const pathFor = path => path === "learned-templates.json" ? "local/picker-learned-templates.json" : path;
    return {
        readTextSync(path) { return file.readTextSync(pathFor(path)); },
        writeTextSync(path, ...args) { return file.writeTextSync(pathFor(path), ...args); },
        readImageMatSync(path) { return file.readImageMatSync(pathFor(path)); },
    };
}

export function createPickerAdapter({ host, config = {}, isCancelled = () => false, now = Date.now, factory = createOptimizedPicker }) {
    const cfg = parseConfig({ ...config, durationSeconds: "0", saveReport: false });
    // 宿主方法保留接收者，按键与滚动后的等待由拾取器自身控制。
    const invoke = (method, ...args) => host[method](...args);
    const runtime = {
        oc: host.OpenCvSharp?.OpenCvSharp ?? host.OpenCvSharp,
        Mat: host.Mat,
        ImageRegion: host.ImageRegion,
        RecognitionObject: host.RecognitionObject,
        host: host.host,
        log: host.log,
        file: createPickerFileProxy(host.file),
        genshin: host.genshin,
        captureGameRegion: () => invoke("captureGameRegion"),
        keyPress: key => invoke("keyPress", key),
        verticalScroll: delta => invoke("verticalScroll", delta),
        sleep: ms => invoke("sleep", ms),
    };
    let picker, capture, closed = false;

    function startRouteCapture(onPick) {
        if (closed || capture) throw Error("拾取器已关闭或仍在记录另一条路线");
        if (isCancelled()) throw Error("拾取已取消");
        const current = { active: true, onPick, error: null, work: null };
        capture = current;
        try {
            if (!picker) picker = factory(cfg, {
                runtime, now,
                checkCancelled() {
                    if (!capture?.active || isCancelled()) throw Error("拾取已停止");
                },
                onPick(event) {
                    if (capture?.active && !isCancelled()) capture.onPick({ ...event, pickedAtMs: now() });
                },
            });
        } catch (error) {
            capture = null;
            throw error;
        }
        // 第一帧交给路线启动之后处理。每帧让出执行权，直到路线退出或宿主取消。
        current.work = Promise.resolve().then(async () => {
            try {
                while (current.active && !isCancelled()) {
                    await picker.tick();
                    if (current.active && !isCancelled()) await host.sleep(cfg.frameIntervalMs);
                }
            } catch (error) {
                if (current.active && !isCancelled()) current.error = error;
            }
        });
        return current;
    }

    async function stopRouteCapture() {
        const current = capture;
        if (!current) return null;
        current.active = false;
        await current.work;
        if (capture === current) capture = null;
        return current.error;
    }

    return {
        startRouteCapture, stopRouteCapture,
        async runRouteWithPicker(routeFn, onPick) {
            startRouteCapture(onPick);
            let result, routeError, pickerError;
            try { result = await routeFn(); }
            catch (error) { routeError = error; }
            finally { pickerError = await stopRouteCapture(); }
            return { result, routeError, pickerError };
        },
        async close() {
            if (closed) return;
            closed = true;
            try { await stopRouteCapture(); }
            finally { if (picker) picker.close(); }
        },
    };
}
