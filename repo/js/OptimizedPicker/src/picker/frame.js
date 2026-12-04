import { createPackedBmpReader } from "./lab-ink.js";
import { disposeAll, keep, scratch, using, write } from "./native.js";

const NO_SCROLLBAR = Object.freeze({
    present: false, atTopHint: false, atBottomHint: false, thumbTop: null, thumbBottom: null,
});

export const isOffCenterF = (f, s) => Math.abs(f.y - s(523)) >= Math.max(4, s(18));

// 三个锚点各自允许一个像素的偏移，靠边时只读取有效坐标。
export function hasScrollIconNear(s, width, height, matches) {
    const x = s(1062);
    const near = (anchor, blue, green, red) => {
        const y = s(anchor);
        for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                const px = x + dx, py = y + dy;
                if (px >= 0 && px < width && py >= 0 && py < height && matches(px, py, blue, green, red)) return true;
            }
        }
        return false;
    };
    return near(537, 44, 233, 255) && near(524, 255, 255, 255) && near(554, 255, 255, 255);
}

export function createFrameReader(runtime, checkCancelled = () => {}) {
    const { oc, file, host, RecognitionObject } = runtime;
    const cv = oc.Cv2;
    const resources = [];
    let icons;
    let geometry;
    let reader;

    function bounded(x, y, w, h) {
        if (x < 0 || y < 0 || x + w > geometry.width || y + h > geometry.height || w < 1 || h < 1) {
            return null;
        }
        return { x, y, w, h };
    }

    function clipped(x, y, w, h) {
        const left = Math.max(0, x);
        const top = Math.max(0, y);
        return bounded(left, top, Math.min(geometry.width, x + w) - left, Math.min(geometry.height, y + h) - top);
    }

    function setup(frame) {
        const { Width: width, Height: height } = frame.srcMat;
        if (geometry?.width === width && geometry.height === height) return geometry;
        const scale = Math.min(width / 1920, height / 1080);
        if (!(scale >= 1 / 3)) throw new Error("游戏截图尺寸无效");
        disposeAll(resources);
        const s = n => Math.trunc(n * scale);
        geometry = { width, height, scale, s };
        const loadMat = name => {
            const path = "assets/1920x1080/" + name + ".png";
            let mat = keep(resources, file.readImageMatSync(path));
            if (!mat || mat.Empty()) throw new Error(`图标加载失败 ${path}`);
            if (scale !== 1) {
                mat = keep(resources, mat.Resize(new oc.Size(Math.max(1, Math.round(mat.Width * scale)),
                    Math.max(1, Math.round(mat.Height * scale)))));
            }
            return mat;
        };
        const loadIcon = name => {
            const mat = loadMat(name);
            const ro = RecognitionObject.templateMatch(mat);
            if (ro.TemplateImageGreyMat !== mat) keep(resources, ro.TemplateImageGreyMat);
            ro.DrawOnWindow = false;
            return ro;
        };
        try {
            const investigate = keep(resources, loadMat("icon_investigate").ExtractChannel(0));
            const hand = keep(resources, loadMat("icon_hand").ExtractChannel(0));
            const settings = keep(resources, loadMat("icon_settings").ExtractChannel(0));
            icons = { f: loadIcon("F"), l: loadIcon("L"), investigate, hand, settings };
            return geometry;
        } catch (error) {
            close();
            throw error;
        }
    }

    function close() {
        geometry = icons = null;
        try { disposeAll(resources); } finally {
            reader?.close();
            reader = null;
        }
    }

    function find(frame, icon, rect) {
        if (!rect) return null;
        return using(frame.deriveCrop(rect.x, rect.y, rect.w, rect.h), area =>
            using(area.find(icon), hit => hit.isExist()
                ? { x: hit.X + rect.x, y: hit.Y + rect.y, w: hit.Width, h: hit.Height } : null));
    }

    function findF(frame) {
        const { s } = geometry;
        return find(frame, icons.f, bounded(s(1090), s(330), s(60), s(420)));
    }

    function isTransitionF(f) {
        const { s } = geometry;
        return f.x - s(1103) >= Math.max(4, s(4));
    }

    function gate(frame) {
        const { s, width } = geometry;
        if (find(frame, icons.l, bounded(width - s(110), s(550), s(70), s(100)))) return "L";
        return null;
    }

    function textRect(f, width) {
        const { s } = geometry;
        const x = f.x + s(122);
        const y = f.y + Math.floor(f.h / 2) - s(14);
        return bounded(x, y, Math.min(s(width), geometry.width - x), s(28));
    }

    function textRectPadded(f, width, pad) {
        const rect = textRect(f, width);
        if (!rect) return null;
        const { scale } = geometry;
        const padding = Math.round(pad * scale);
        const left = Math.min(rect.x, padding);
        const right = Math.min(geometry.width - rect.x - rect.w, padding);
        // 匹配偏移用重采样后的逻辑像素，保留截图边缘实际可用的余量。
        const canonicalPad = n => n === padding ? pad : Math.min(pad, Math.round(n / scale));
        return { ...rect, x: rect.x - left, w: rect.w + left + right,
            padLeft: canonicalPad(left), padRight: canonicalPad(right) };
    }

    function withCrop(frame, rect, action) {
        if (!rect) return null;
        return using(frame.srcMat.SubMat(rect.y, rect.y + rect.h, rect.x, rect.x + rect.w), action);
    }

    function withBgr(mat, action) {
        const channels = mat.Channels();
        if (channels === 4) return using(mat.CvtColor(oc.ColorConversionCodes.BGRA2BGR), action);
        if (channels !== 3) throw new Error(`截图需要 BGR 或 BGRA，实际通道数 ${channels}`);
        return action(mat);
    }

    function withBgrSize(frame, rect, width, height, action) {
        return withCrop(frame, rect, mat => withBgr(mat, bgr => {
            if (bgr.Width === width && bgr.Height === height) return action(bgr);
            return using(bgr.Resize(new oc.Size(width, height)), action);
        }));
    }

    function withText(frame, rect, width, action) {
        return withBgrSize(frame, rect, width, 28, action);
    }

    function leftIconRect(f) {
        const { s } = geometry;
        return clipped(f.x + s(60), f.y - s(4), s(55), f.h + s(8));
    }

    function classifyLeftIcon(frame, f) {
        const kind = withCrop(frame, leftIconRect(f), mat => withBgr(mat, bgr =>
            using(bgr.CvtColor(oc.ColorConversionCodes.BGR2HSV), hsv =>
                using(oc.InputArray.Create(hsv), measureIcon)))) ?? "unknown";
        if (kind !== "monochrome_ui" && kind !== "white_icon_candidate") return kind;
        if (hasColoredText(frame, f)) return "unknown";
        return kind === "monochrome_ui" || whiteIconKind(frame, f) ? "monochrome_ui" : "unknown";
    }

    function writeHsvMask(input, mat, sMin, sMax, vMin, vMax = 255) {
        write(oc, mat, dst => cv.InRange(input, new oc.Scalar(0, sMin, vMin),
            new oc.Scalar(179, sMax, vMax), dst));
    }

    function measureIcon(hsv) {
        const mats = [];
        try {
            const mask = scratch(runtime, mats);
            const count = (sMin, vMin, sMax = 255) => {
                writeHsvMask(hsv, mask.mat, sMin, sMax, vMin);
                return cv.CountNonZero(mask.input);
            };
            const factor = geometry.scale ** 2;
            const colored = count(45, 140);
            if (colored < 25 * factor) {
                const wht210 = count(0, 210, 25);
                if (wht210 >= Math.round(150 * factor)) {
                    const wht245 = count(0, 245, 20);
                    const ratio = wht245 / wht210;
                    // 留影等细线图标的亮白像素更少，要求图标近乎无色。
                    const solid = colored < Math.round(25 * factor) && wht245 >= Math.round(100 * factor) && ratio >= 0.35;
                    const thin = colored <= Math.round(5 * factor) && wht245 >= Math.round(35 * factor) && ratio >= 0.15;
                    if (colored / count(0, 140) < 0.08) {
                        if (solid || thin) return "monochrome_ui";
                        // 图标淡入时可能没有满亮像素，留给白色交互图标的模板复核。
                        if (wht210 >= 150 * factor) return "white_icon_candidate";
                    }
                }
            }
            return colored >= Math.round(60 * factor) ? "colored_item" : "unknown";
        } finally {
            disposeAll(mats);
        }
    }

    // 白亮图标也可对应稀有度彩字，亮度与白字占比一起过滤场景彩斑。
    function hasColoredText(frame, row) {
        return withCrop(frame, textRect(row, 140), mat => withBgr(mat, bgr => {
            const mats = [];
            try {
                const hsv = keep(mats, bgr.CvtColor(oc.ColorConversionCodes.BGR2HSV));
                const input = keep(mats, oc.InputArray.Create(hsv));
                const mask = scratch(runtime, mats);
                const factor = geometry.scale ** 2;
                writeHsvMask(input, mask.mat, 60, 255, 200);
                const colored = cv.CountNonZero(mask.input);
                if (colored < Math.round(80 * factor)) return false;
                writeHsvMask(input, mask.mat, 0, 30, 215);
                const white = cv.CountNonZero(mask.input);
                return white < Math.round(120 * factor) || colored > 2 * white;
            } finally {
                disposeAll(mats);
            }
        })) === true;
    }

    // 白色交互图标共用近白像素的 V 掩码。
    function withWhiteIconScores(frame, row, action) {
        return withCrop(frame, leftIconRect(row), mat => withBgr(mat, bgr => {
            const mats = [];
            try {
                const hsv = keep(mats, bgr.CvtColor(oc.ColorConversionCodes.BGR2HSV));
                const input = mat => keep(mats, oc.InputArray.Create(mat));
                const mask = scratch(runtime, mats);
                writeHsvMask(input(hsv), mask.mat, 0, 35, 160);
                if (cv.CountNonZero(mask.input) === 0) return null;
                const value = input(keep(mats, hsv.ExtractChannel(2)));
                const white = scratch(runtime, mats);
                write(oc, white.mat, dst => cv.CopyTo(value, dst, mask.input));
                const response = scratch(runtime, mats);
                const min = host.newVar(host.toDouble(0));
                const max = host.newVar(host.toDouble(0));
                return action(template => {
                    if (bgr.Width < template.Width || bgr.Height < template.Height) return 0;
                    using(oc.InputArray.Create(template), target =>
                        write(oc, response.mat, dst =>
                            cv.MatchTemplate(white.input, target, dst, oc.TemplateMatchModes.CCoeffNormed)));
                    cv.MinMaxLoc(response.input, min.out, max.out);
                    return Number(max.value);
                });
            } finally {
                disposeAll(mats);
            }
        }));
    }

    function isInvestigateIcon(frame, row) {
        return withWhiteIconScores(frame, row, score => score(icons.investigate) >= 0.80) === true;
    }

    function isHandIcon(frame, row) {
        return withWhiteIconScores(frame, row, score => score(icons.hand) >= 0.85) === true;
    }

    function isSettingsIcon(frame, row) {
        return withWhiteIconScores(frame, row, score => score(icons.settings) >= 0.85) === true;
    }

    function whiteIconKind(frame, row) {
        return withWhiteIconScores(frame, row, score => {
            // 白手优先确认，调查白名单只对明确的放大镜生效。
            if (score(icons.hand) >= 0.85) return "hand";
            if (score(icons.investigate) >= 0.80) return "investigate";
            return score(icons.settings) >= 0.85 ? "settings" : null;
        });
    }

    function readPixels(mat) {
        reader ??= createPackedBmpReader(runtime, checkCancelled);
        return reader.read(mat);
    }

    // 徽标先在原生矩阵验证暗底和白字，通过后才搬运像素。
    function readStackBadgeBgr(frame, row) {
        const { s } = geometry;
        const rect = clipped(row.x + s(82), row.y + s(16), s(38), s(26));
        return withBgrSize(frame, rect, 38, 26, bgr => {
            const mats = [];
            try {
                const hsv = keep(mats, bgr.CvtColor(oc.ColorConversionCodes.BGR2HSV));
                const mask = scratch(runtime, mats);
                const count = (y, bottom, x, right, sMax, vMin, vMax) =>
                    using(hsv.SubMat(y, bottom, x, right), area =>
                        using(oc.InputArray.Create(area), input => {
                            writeHsvMask(input, mask.mat, 0, sMax, vMin, vMax);
                            return cv.CountNonZero(mask.input);
                        }));
                if (count(2, 25, 10, 37, 255, 0, 55) < 80 || count(4, 22, 4, 33, 35, 180, 255) < 14) return null;
                return readPixels(bgr);
            } finally {
                disposeAll(mats);
            }
        });
    }

    // 按 1920×1080 坐标逐行测量滑块，并检查中心和两侧的轨道反差。
    function readScrollbar(frame) {
        const { s } = geometry;
        const x = s(1497);
        const y = s(349);
        const width = 18;
        const height = 380;
        const rect = bounded(x, y, s(1515) - x, s(729) - y);
        return withBgrSize(frame, rect, width, height, bgr => {
            const mats = [];
            try {
                const hsv = keep(mats, bgr.CvtColor(oc.ColorConversionCodes.BGR2HSV));
                const center = keep(mats, hsv.SubMat(0, height, 6, 12));
                const input = keep(mats, oc.InputArray.Create(center));
                const mask = scratch(runtime, mats);
                writeHsvMask(input, mask.mat, 0, 35, 205);
                if (cv.CountNonZero(mask.input) < 25 * 3) return NO_SCROLLBAR;
                const brightRows = keep(mats, mask.mat.Reduce(oc.ReduceDimension.Column, oc.ReduceTypes.Avg, -1));
                const bright = readPixels(brightRows);
                let longest = 0;
                let end = 0;
                let run = 0;
                for (let i = 0; i < height; i++) {
                    run = bright[i] >= 128 ? run + 1 : 0;
                    if (run > longest) {
                        longest = run;
                        end = i;
                    }
                }
                if (longest < 25) return NO_SCROLLBAR;
                const values = readPixels(keep(mats, hsv.ExtractChannel(2)));
                let thumbContrastRows = 0;
                let darkTrackRows = 0;
                for (let offset = 0; offset < values.length; offset += width) {
                    let centerSum = 0;
                    let flankSum = 0;
                    for (let col = 6; col < 12; col++) centerSum += values[offset + col];
                    for (let col = 0; col < 4; col++) flankSum += values[offset + col] + values[offset + 14 + col];
                    const centerV = centerSum / 6;
                    const flankV = flankSum / 8;
                    if (bright[offset / width] >= 128 && centerV - flankV >= 20) thumbContrastRows++;
                    if (flankV - centerV >= 10 && centerV <= 195) darkTrackRows++;
                }
                if (thumbContrastRows < 25 && darkTrackRows < 10) return NO_SCROLLBAR;
                const thumbBottom = 349 + end;
                const thumbTop = thumbBottom - longest + 1;
                return { present: true, atTopHint: thumbTop <= 355, atBottomHint: thumbBottom >= 722, thumbTop, thumbBottom };
            } finally {
                disposeAll(mats);
            }
        }) ?? NO_SCROLLBAR;
    }

    function captureListThumb(frame, f) {
        const { s } = geometry;
        const baseX = f ? f.x : s(1103);
        const rect = bounded(baseX + s(60), s(343), s(200), s(332));
        return withCrop(frame, rect, mat => {
            const code = mat.Channels() === 4 ? oc.ColorConversionCodes.BGRA2GRAY : oc.ColorConversionCodes.BGR2GRAY;
            return using(mat.CvtColor(code), gray => using(
                gray.Resize(new oc.Size(24, 24), 0, 0, oc.InterpolationFlags.Area), readPixels));
        });
    }

    function hasRowPill(frame, row) {
        const { s } = geometry;
        const rect = clipped(row.x + s(80), row.y + row.h - s(2), s(100), s(4));
        return withCrop(frame, rect, mat => {
            const code = mat.Channels() === 4 ? oc.ColorConversionCodes.BGRA2GRAY : oc.ColorConversionCodes.BGR2GRAY;
            return using(mat.CvtColor(code), gray =>
                using(oc.InputArray.Create(gray), input => oc.Cv2.Mean(input).Val0 <= 130));
        }) === true;
    }

    function hasScrollIcon(frame) {
        const { s } = geometry;
        const mat = frame.srcMat;
        const type = mat.Channels() === 4 ? oc.Vec4b : oc.Vec3b;
        return hasScrollIconNear(s, geometry.width, geometry.height, (x, y, blue, green, red) => {
            const pixel = mat.Get(type, y, x);
            return Math.abs(pixel.Item0 - blue) <= 15 && Math.abs(pixel.Item1 - green) <= 15
                && Math.abs(pixel.Item2 - red) <= 15;
        });
    }

    return { setup, findF, isTransitionF, isOffCenterF: f => isOffCenterF(f, geometry.s), gate, textRect, textRectPadded, withText, classifyLeftIcon,
        isInvestigateIcon, isHandIcon, isSettingsIcon, whiteIconKind, readStackBadgeBgr, readScrollbar, captureListThumb,
        hasRowPill, hasScrollIcon, close };
}
