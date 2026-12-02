import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDemand } from '../../src/core/demand.js';
import { buildRouteIndex } from '../../src/core/route-index.js';
import { loadCatalog } from '../../src/runtime/config.js';
import { createEmptyState, sanitizeAccountName } from '../../src/runtime/storage.js';
import { NO_TARGET, syncSettingsOptions } from '../../src/runtime/settings-sync.js';
import { ApiError, createFiles, validName } from './files.mjs';
import { label, object, orderData, partyData, ruleData, settingsData, targetData, weightData } from './validation.mjs';
import { syllables } from './pinyin-data.mjs';

const toolDir = path.dirname(fileURLToPath(import.meta.url));
const scriptDir = path.resolve(toolDir, '../..');
const emptyParties = { defaultParty: '', parties: [], retryAtStatue: false };
const emptyRules = { directories: {}, routes: {} };
const defaultAccount = '默认账户';
const maxBodyBytes = 1024 * 1024;
const publicFiles = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
};

function pinyin(name) {
  const words = Array.from(name, symbol => syllables[symbol] || (/^[a-z0-9]$/iu.test(symbol) ? symbol.toLowerCase() : ''));
  return { pinyin: words.join(''), initials: words.map(word => word.slice(0, 1)).join('') };
}

// 使用原始 HTTP 路径校验，避免 URL 解析器先折叠编码后的点段。
function requestPath(rawUrl) {
  const [raw] = rawUrl.split('?', 1);
  if (!raw.startsWith('/')) throw new ApiError(400, '请求路径无效');
  if (raw === '/') return [];
  try {
    return raw.slice(1).split('/').map(segment => validName(decodeURIComponent(segment)));
  } catch (error) {
    if (error instanceof URIError) throw new ApiError(400, '请求路径编码无效');
    throw error;
  }
}

function isMutation(method) {
  return method === 'POST' || method === 'PUT' || method === 'DELETE';
}

async function bodyJson(request) {
  const parts = [];
  let bytes = 0;
  if (request.headers['content-length'] > maxBodyBytes) throw new ApiError(413, '配置内容超过 1 MiB');
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes <= maxBodyBytes) parts.push(chunk);
  }
  if (bytes > maxBodyBytes) throw new ApiError(413, '配置内容超过 1 MiB');
  if (!bytes) return {};
  if (!/^application\/json(?:\s*;|$)/iu.test(request.headers['content-type'] || '')) {
    throw new ApiError(415, '配置请求须使用 application/json');
  }
  try {
    return object(JSON.parse(Buffer.concat(parts).toString('utf8')), '请求内容');
  } catch (error) {
    if (error instanceof SyntaxError) throw new ApiError(400, '请求 JSON 格式错误');
    throw error;
  }
}

function send(response, status, value, type = 'application/json; charset=utf-8') {
  response.writeHead(status, {
    'Content-Type': type,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  });
  response.end(type.startsWith('application/json') ? JSON.stringify(value) : value);
}

// 索引仅读。返回真实目录结构，叶节点附带核心索引熔合后的有效规则。
function pathingTree(files, catalog, parties, routeRules) {
  const source = [];
  function readDirectory(id, name) {
    const children = [];
    for (const entry of files.list(id)) {
      const relPath = `${id}/${entry.name}`;
      if (entry.isDirectory()) {
        children.push(readDirectory(relPath, entry.name));
      } else if (entry.isFile() && /\.json$/iu.test(entry.name)) {
        try {
          source.push({ relPath, text: files.readText(relPath) });
        } catch (error) {
          source.push({ relPath, text: '', error: error.message });
        }
        children.push({ type: 'route', id: relPath, name: entry.name });
      }
    }
    const routeCount = children.reduce((sum, child) => sum + (child.routeCount ?? 1), 0);
    return { type: 'directory', id, name, children, routeCount };
  }
  const tree = readDirectory('pathing', 'pathing');
  const result = buildRouteIndex({ files: source, catalog, parties, routeRules });
  // 工具只需要路线摘要。路径中的所有空间节点由 BetterGI 执行时载入。
  const routes = result.routes.map(({ waypoints, ...route }) => ({ ...route, waypointCount: waypoints.length }));
  return { tree, routes, problems: result.problems };
}

function accountPath(raw) {
  validName(raw);
  return `local/accounts/${validName(sanitizeAccountName(raw))}.json`;
}

function resetRoute(state, input) {
  const routeId = label(input.routeId, '路线 ID');
  const versions = Object.hasOwn(state.routeLearning, routeId) ? state.routeLearning[routeId] : null;
  if (!versions) throw new ApiError(404, '该账户没有这条路线的学习数据');
  const hashes = input.contentHash == null ? Object.keys(versions) : [label(input.contentHash, '路线指纹')];
  for (const hash of hashes) {
    if (!Object.hasOwn(versions, hash)) throw new ApiError(404, '找不到该版本的学习数据');
    if (input.action === 'release') {
      const stats = versions[hash];
      stats.isolatedUntilMs = 0;
      stats.consecutiveFailures = 0;
      stats.consecutiveZeroYields = 0;
      delete stats.isolationReason;
    } else if (input.action === 'reset' || input.action == null) {
      delete versions[hash];
    } else {
      throw new ApiError(400, '未知的学习重置操作');
    }
  }
  if (Object.keys(versions).length === 0) delete state.routeLearning[routeId];
}

export function createConfigServer({ root = scriptDir } = {}) {
  const files = createFiles(root);
  const catalog = () => loadCatalog(files.readJson);
  const parties = () => files.readJson('local/parties.json', emptyParties);
  const rules = () => files.readJson('local/route-rules.json', emptyRules);
  const readSettings = () => files.readJson('settings.json');
  const readState = name => {
    const stored = object(files.readJson(accountPath(name), {}), '账户状态');
    return { ...createEmptyState(), ...stored };
  };
  const index = domain => pathingTree(files, domain, parties(), rules());

  function bootstrap() {
    const domain = catalog();
    const settings = readSettings();
    const accounts = new Set([defaultAccount, ...files.names('local/accounts')]);
    const configuredAccount = settings.find(setting => setting.name === 'accountName')?.default;
    if (configuredAccount) accounts.add(configuredAccount);
    const aliases = new Map();
    for (const [alias, name] of Object.entries(domain.itemAliases ?? {})) {
      if (!aliases.has(name)) aliases.set(name, []);
      aliases.get(name).push({ name: alias, ...pinyin(alias) });
    }
    return {
      items: domain.items.map(item => ({ ...item, ...pinyin(item.name), aliases: aliases.get(item.name) ?? [] })),
      defaultWeights: domain.defaultWeights,
      recipes: domain.recipes,
      quotaCaps: domain.quotaCaps,
      accounts: [...accounts],
      settings,
    };
  }

  function collection(method, kind, name, action, input, params) {
    const parent = `local/${kind}`;
    if (!name && method === 'GET') return { names: files.names(parent) };
    name = validName(name ?? params.get('name') ?? input.fileName ?? input.name);
    const relative = `${parent}/${name}.json`;
    if (action === 'preview-expand' && kind === 'orders' && method === 'POST') {
      const domain = catalog();
      const previous = files.readJson(relative, null);
      const draft = input.order ? orderData(input.order, name, domain, previous) : files.readJson(relative);
      const targetFile = input.targetFile;
      const targets = targetFile && targetFile !== NO_TARGET
        ? files.readJson(`local/targets/${validName(targetFile)}.json`)
        : null;
      const state = readState(input.account ?? defaultAccount);
      const executable = new Set(index(domain).routes
        .filter(route => !route.disabled && ['pathing-collect', 'monster-farm'].includes(route.providerType))
        .flatMap(route => Object.keys(route.declaredYields ?? route.priorYields ?? {})));
      return buildDemand({
        order: draft,
        targets,
        inventory: state.inventory,
        orderProgress: state.orderProgress,
        catalog: domain,
        hasDirectRoute: item => executable.has(item),
        userOverrides: files.readJson('local/weights.json', {}),
      });
    }
    if (action) throw new ApiError(404, '接口不存在');
    if (method === 'GET') return files.readJson(relative);
    if (method === 'DELETE') {
      files.deleteJson(relative);
      return { deleted: name };
    }
    if (method === 'PUT') {
      const domain = catalog();
      const next = kind === 'orders'
        ? orderData(input.data ?? input, name, domain, files.readJson(relative, null))
        : targetData(input.data ?? input, name, domain);
      files.writeJson(relative, next);
      return next;
    }
    throw new ApiError(405, '该接口不支持此方法');
  }

  function api(method, route, input, params) {
    const [area, name, action, extra] = route;
    if (extra != null) throw new ApiError(404, '接口不存在');
    if (area === 'orders' || area === 'targets') return collection(method, area, name, action, input, params);
    if (area === 'accounts' && name && action) {
      if (method === 'GET' && action === 'state') return readState(name);
      if (method === 'POST' && (action === 'reset-route' || action === 'reset-order')) {
        const state = readState(name);
        if (action === 'reset-route') resetRoute(state, input);
        else {
          const id = label(input.orderId, '订单 ID');
          if (!Object.hasOwn(state.orderProgress, id)) throw new ApiError(404, '该账户没有这张订单的进度');
          delete state.orderProgress[id];
        }
        files.writeJson(accountPath(name), state);
        return state;
      }
    }
    if (area === 'pathing' && name === 'tree' && !action && method === 'GET') return index(catalog());
    if (name || action) throw new ApiError(404, '接口不存在');
    if (area === 'bootstrap' && method === 'GET') return bootstrap();
    if (area === 'sync-settings' && method === 'POST') {
      const next = syncSettingsOptions(readSettings(), files.names('local/orders'), files.names('local/targets'));
      files.writeJson('settings.json', next);
      return next;
    }
    if (area === 'settings' && method === 'PUT') {
      const next = settingsData(input, readSettings());
      files.writeJson('settings.json', next);
      return next;
    }
    if (area === 'parties' || area === 'route-rules' || area === 'weights') {
      const relative = `local/${area}.json`;
      const definitions = {
        parties: [parties, () => partyData(input)],
        'route-rules': [rules, () => ruleData(input, catalog())],
        weights: [() => files.readJson(relative, {}), () => weightData(input, catalog())],
      };
      const [read, parse] = definitions[area];
      if (method === 'GET') return read();
      if (method === 'PUT') {
        const next = parse();
        files.writeJson(relative, next);
        return next;
      }
      throw new ApiError(405, '该接口不支持此方法');
    }
    throw new ApiError(404, '接口不存在');
  }

  // 拒绝跨源网页与 DNS rebinding。浏览器只通过服务实际监听的回环地址操作。
  const server = http.createServer(async (request, response) => {
    try {
      const host = `127.0.0.1:${server.address().port}`;
      if (request.headers.host !== host || (request.headers.origin && request.headers.origin !== `http://${host}`)) {
        throw new ApiError(403, '仅允许回环同源访问');
      }
      const parts = requestPath(request.url);
      if (parts[0] !== 'api') {
        const file = publicFiles[`/${parts.join('/')}`];
        if (!file || request.method !== 'GET') throw new ApiError(404, '页面不存在');
        const [name, type] = file;
        send(response, 200, fs.readFileSync(path.join(toolDir, 'public', name)), type);
        return;
      }
      const params = new URL(request.url, `http://${host}`).searchParams;
      const input = isMutation(request.method) ? await bodyJson(request) : {};
      send(response, 200, api(request.method, parts.slice(1), input, params));
    } catch (error) {
      if (!(error instanceof ApiError)) console.error(error);
      send(response, error instanceof ApiError ? error.status : 500, {
        error: error instanceof ApiError ? error.message : '读取或保存配置失败，请查看服务端日志',
      });
    }
  });
  return server;
}

export async function listenConfigServer({ root = scriptDir, port = 17865, attempts = 25 } = {}) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('端口须为 0 至 65535 的整数');
  const server = createConfigServer({ root });
  for (let number = port; number <= 65535 && number < port + attempts; number++) {
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(number, '127.0.0.1', () => {
          server.removeListener('error', reject);
          resolve();
        });
      });
      return { server, url: `http://127.0.0.1:${server.address().port}` };
    } catch (error) {
      if (error.code !== 'EADDRINUSE') throw error;
    }
  }
  throw new Error('端口不可用，请通过 --port 指定其他端口');
}

// 浏览器由启动器打开。命令行运行服务时也可直接复制输出地址。
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    let port = 17865;
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '--port' && args[i + 1]) port = Number(args[++i]);
      else if (args[i] !== '--no-open') throw new Error('用法：node server.mjs [--port 17865] [--no-open]');
    }
    const { url } = await listenConfigServer({ port });
    console.log(url);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
