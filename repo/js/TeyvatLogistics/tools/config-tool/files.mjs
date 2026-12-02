import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const forbidden = /[<>:"/\\|?*\u0000-\u001f\u007f]/u;
const windowsDevice = /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/iu;

// 拒绝 Windows 特殊文件名及所有可改变路径语义的输入。
export function validName(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 140 ||
      value !== value.trim() || value === '.' || value === '..' || value.endsWith('.') ||
      forbidden.test(value) || windowsDevice.test(value)) {
    throw new ApiError(400, '文件名或路径段无效');
  }
  return value;
}

const domainData = new Set([
  'material-cd.json', 'material-alias.json', 'item-caps.json',
  'default-weights.json', 'resource-groups.json', 'recipes.json',
]);
const localFiles = new Set(['parties.json', 'route-rules.json', 'weights.json', 'recipes-custom.json']);
const collections = new Set(['orders', 'targets', 'accounts']);

function permitted(parts, write) {
  const [first, second, third] = parts;
  if (first === 'settings.json' && parts.length === 1) return true;
  if (first === 'local') {
    return (parts.length === 2 && localFiles.has(second)) ||
      (collections.has(second) && (parts.length === 2 || (parts.length === 3 && third.endsWith('.json'))));
  }
  if (write) return false;
  if (first === 'pathing') return true;
  if (first === 'assets' && second === 'data' && parts.length === 3) return domainData.has(third);
  return parts.join('/') === 'vendor/BackpackScanner/assets/meta/catalog.json';
}

// 逐级检查软链接与目录联接，禁止利用任一中间路径离开脚本根目录。
export function createFiles(root) {
  const realRoot = fs.realpathSync(root);
  function checked(relPath, write = false) {
    const parts = relPath.split('/').map(validName);
    if (!permitted(parts, write)) throw new ApiError(400, '访问的路径不在白名单内');
    let absolute = realRoot;
    for (let i = 0; i < parts.length; i++) {
      absolute = path.join(absolute, parts[i]);
      let entry = fs.lstatSync(absolute, { throwIfNoEntry: false });
      if (!entry && write && i < parts.length - 1) {
        fs.mkdirSync(absolute);
        entry = fs.lstatSync(absolute);
      }
      if (entry?.isSymbolicLink()) throw new ApiError(400, '路径包含符号链接或目录联接');
      if (entry && i < parts.length - 1 && !entry.isDirectory()) {
        throw new ApiError(400, '路径的中间项必须是目录');
      }
    }
    return absolute;
  }

  function readText(relPath) {
    const absolute = checked(relPath);
    if (fs.existsSync(absolute) && !fs.statSync(absolute).isFile()) {
      throw new ApiError(400, '路径必须指向普通文件');
    }
    return fs.readFileSync(absolute, 'utf8').replace(/^\uFEFF/u, '');
  }

  function readJson(relPath, fallback) {
    try {
      return JSON.parse(readText(relPath));
    } catch (error) {
      if (error.code === 'ENOENT' && fallback !== undefined) return fallback;
      if (error.code === 'ENOENT') throw new ApiError(404, `找不到 ${relPath}`);
      if (error instanceof SyntaxError) throw new ApiError(409, `${relPath} 的 JSON 无法读取，已保留原文件`);
      throw error;
    }
  }

  // 已有文件必须仍可解析。临时文件与目标同目录，写完后一次替换。
  function writeJson(relPath, value) {
    const absolute = checked(relPath, true);
    if (fs.existsSync(absolute)) readJson(relPath);
    const temporary = path.join(path.dirname(absolute), `.${randomUUID()}.tmp`);
    try {
      fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
      fs.renameSync(temporary, absolute);
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  }

  function deleteJson(relPath) {
    readJson(relPath);
    fs.unlinkSync(checked(relPath, true));
  }

  function list(dir) {
    const absolute = checked(dir);
    if (!fs.existsSync(absolute)) return [];
    return fs.readdirSync(absolute, { withFileTypes: true })
      .filter(entry => !entry.isSymbolicLink())
      .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
  }

  function names(dir) {
    return list(dir).filter(entry => entry.isFile() && entry.name.endsWith('.json'))
      .map(entry => entry.name.slice(0, -5));
  }

  return { readText, readJson, writeJson, deleteJson, list, names };
}
