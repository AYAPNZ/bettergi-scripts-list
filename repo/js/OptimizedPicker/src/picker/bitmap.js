const ROI_W = 140;
const ROI_H = 28;
const BMP_HEADER_BYTES = 54;
const MAX_BMP_BYTES = 4096 + ROI_W * ROI_H * 4;
const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64_VALUES = Int8Array.from({ length: 128 }, (_, code) => BASE64.indexOf(String.fromCharCode(code)));

export function encodeBase64(bytes) {
    let text = "";
    for (let i = 0; i < bytes.length; i += 3) {
        const a = bytes[i], b = bytes[i + 1] ?? 0, c = bytes[i + 2] ?? 0;
        text += BASE64[a >> 2] + BASE64[((a & 3) << 4) | (b >> 4)]
            + (i + 1 < bytes.length ? BASE64[((b & 15) << 2) | (c >> 6)] : "=")
            + (i + 2 < bytes.length ? BASE64[c & 63] : "=");
    }
    return text;
}

// 模板包使用标准 Base64。
export function decodeBase64(text, checkCancelled = () => {}) {
    if (typeof text !== "string" || text.length > Math.ceil(MAX_BMP_BYTES / 3) * 4) {
        throw new Error("Base64 输入类型或长度无效");
    }
    const padding = text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0;
    const length = text.length - padding;
    if (length % 4 === 1 || (padding && text.length % 4 !== 0)) {
        throw new Error("Base64 长度或填充无效");
    }
    const bytes = new Uint8Array(Math.floor(length * 6 / 8));
    let bits = 0;
    let value = 0;
    let index = 0;
    for (let i = 0; i < length; i++) {
        if ((i & 1023) === 0) checkCancelled();
        const code = BASE64_VALUES[text.charCodeAt(i)];
        if (code === undefined || code < 0) throw new Error("Base64 字符无效");
        value = (value << 6) | code;
        bits += 6;
        if (bits >= 8) {
            bits -= 8;
            bytes[index++] = value >> bits;
            value &= (1 << bits) - 1;
        }
    }
    if (value !== 0) throw new Error("Base64 末尾残余位无效");
    return bytes;
}

// CLR 数组逐字节跨桥。V8 原生缓冲区只需创建视图。
export function readBytes(raw, checkCancelled = () => {}) {
    if (raw instanceof ArrayBuffer) {
        return new Uint8Array(raw);
    }
    if (ArrayBuffer.isView(raw)) {
        return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
    }
    const clrLength = raw.Length;
    const length = clrLength ?? raw.length;
    if (!Number.isSafeInteger(length) || length <= 0 || length > MAX_BMP_BYTES) return null;
    const getValue = raw[0] === undefined && typeof raw.GetValue === "function";
    const bytes = new Uint8Array(length);
    for (let i = 0; i < length; i++) {
        if ((i & 255) === 0) checkCancelled();
        const value = getValue ? raw.GetValue(i) : raw[i];
        if (!Number.isInteger(value) || value < 0 || value > 255) {
            throw new Error(`BMP 第 ${i} 字节无法读取`);
        }
        bytes[i] = value;
    }
    return bytes;
}

// BMP 24 位和 32 位无压缩像素都是 BGR 顺序，按文件行方向与对齐恢复紧凑数组。
export function unpackBmp(bytes, size, checkCancelled = () => {}) {
    if (!bytes?.length || bytes.length > MAX_BMP_BYTES) return null;
    if (bytes.length < BMP_HEADER_BYTES || bytes[0] !== 0x42 || bytes[1] !== 0x4d) {
        throw new Error("无效的 BMP 文件头");
    }
    const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const offset = header.getUint32(10, true);
    const dibSize = header.getUint32(14, true);
    const w = header.getInt32(18, true);
    const signedH = header.getInt32(22, true);
    const h = Math.abs(signedH);
    const bpp = header.getUint16(28, true);
    if (w !== size.w || h !== size.h) throw new Error(`BMP 宽高 ${w}×${h} 与 Mat 不符`);
    if (dibSize < 40 || offset < 14 + dibSize || header.getUint16(26, true) !== 1 ||
        header.getUint32(30, true) !== 0 || (bpp !== 24 && bpp !== 32)) {
        throw new Error(`不支持的 BMP 头或位深 ${bpp}`);
    }
    const pixelBytes = bpp / 8;
    const stride = Math.ceil(w * pixelBytes / 4) * 4;
    if (offset + h * stride > bytes.length) throw new Error("BMP 像素数据不完整");
    const rowBytes = w * 3;
    const bgr = new Uint8Array(rowBytes * h);
    for (let y = 0; y < h; y++) {
        checkCancelled();
        const start = offset + (signedH < 0 ? y : h - 1 - y) * stride;
        const dest = y * rowBytes;
        if (bpp === 24) {
            bgr.set(bytes.subarray(start, start + rowBytes), dest);
        } else {
            for (let x = 0; x < w; x++) {
                if ((x & 63) === 0) checkCancelled();
                const i = start + x * 4;
                const j = dest + x * 3;
                bgr[j] = bytes[i];
                bgr[j + 1] = bytes[i + 1];
                bgr[j + 2] = bytes[i + 2];
            }
        }
    }
    return { w, h, bgr };
}
