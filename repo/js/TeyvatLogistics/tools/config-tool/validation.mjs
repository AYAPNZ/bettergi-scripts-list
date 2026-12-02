import { randomUUID } from 'node:crypto';
import { ApiError, validName } from './files.mjs';

export function object(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ApiError(400, `${label}必须是对象`);
  }
  return value;
}

function list(value, label) {
  if (!Array.isArray(value)) throw new ApiError(400, `${label}必须是列表`);
  return value;
}

export function label(value, field) {
  if (typeof value !== 'string' || !value.trim() || value.length > 160) {
    throw new ApiError(400, `${field}不能为空且最多 160 字符`);
  }
  return value.trim();
}

function number(value, field, { min = 0, max = Number.MAX_SAFE_INTEGER, integer = false } = {}) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min ||
      value > max || (integer && !Number.isInteger(value))) {
    throw new ApiError(400, `${field}必须为 ${min} 至 ${max} 之间的${integer ? '整数' : '数值'}`);
  }
  return value;
}

function bool(value, field) {
  if (typeof value !== 'boolean') throw new ApiError(400, `${field}必须为布尔值`);
  return value;
}

// 配置只接收业务支持的字段，已保存订单 ID 在编辑时延续。
function entries(value, mode, catalog) {
  const names = new Set();
  return list(value, '物品').map(row => {
    const item = object(row, '物品');
    const name = catalog.canonicalItemName(label(item.item, '物品名称'));
    if (!name || names.has(name)) throw new ApiError(400, `物品为空或重复：${name}`);
    names.add(name);
    const result = { item: name };
    if (mode === 'order') {
      result.quantity = number(item.quantity, `${name}数量`, { min: 1, integer: true });
      if (item.priority != null) result.priority = number(item.priority, '优先级', { min: -100, max: 100, integer: true });
      if (item.expandRecipe != null) result.expandRecipe = bool(item.expandRecipe, '递归展开');
    } else {
      result.target = number(item.target, `${name}目标量`, { integer: true });
      if (item.minKeepCount != null) {
        result.minKeepCount = number(item.minKeepCount, '最低保留量', { integer: true });
      }
    }
    if (item.weight != null) result.weight = number(item.weight, '权重', { min: Number.MIN_VALUE });
    return result;
  });
}

export function orderData(value, name, catalog, previous) {
  object(value, '订单');
  return {
    version: 1,
    orderId: previous?.orderId || (value.orderId == null ? randomUUID() : label(value.orderId, '订单 ID')),
    name: label(value.name ?? name, '订单名称'),
    updatedAt: new Date().toISOString(),
    items: entries(value.items, 'order', catalog),
  };
}

export function targetData(value, name, catalog) {
  object(value, '目标');
  const ids = new Set();
  return {
    version: 1,
    name: label(value.name ?? name, '目标名称'),
    updatedAt: new Date().toISOString(),
    groups: list(value.groups, '目标组').map(group => {
      object(group, '目标组');
      const id = group.id == null ? randomUUID() : label(group.id, '目标组 ID');
      if (ids.has(id)) throw new ApiError(400, `目标组 ID 重复：${id}`);
      ids.add(id);
      return {
        id,
        name: label(group.name, '目标组名'),
        priority: number(group.priority ?? 0, '优先级', { min: -100, max: 100, integer: true }),
        minKeepRatio: number(group.minKeepRatio ?? 0, '最低保留比例', { max: 1 }),
        items: entries(group.items, 'target', catalog),
      };
    }),
  };
}

export function partyData(value) {
  object(value, '队伍配置');
  const names = new Set();
  const parties = list(value.parties, '队伍列表').map(party => {
    object(party, '队伍');
    const name = label(party.name, '队伍名');
    if (names.has(name)) throw new ApiError(400, `队伍名重复：${name}`);
    names.add(name);
    return { name, members: [...new Set(list(party.members ?? [], '角色列表').map(member => label(member, '角色名')))] };
  });
  const defaultParty = value.defaultParty ? label(value.defaultParty, '默认队伍') : '';
  if (defaultParty && !names.has(defaultParty)) throw new ApiError(400, '默认队伍须从列表中选择');
  return { defaultParty, parties, retryAtStatue: bool(value.retryAtStatue ?? false, '神像兜底') };
}

function rulePath(value, kind) {
  const parts = value.split('/').map(validName);
  if (parts[0] !== 'pathing') parts.unshift('pathing');
  if (kind === 'routes' && (parts.length < 2 || !parts.at(-1).toLowerCase().endsWith('.json'))) {
    throw new ApiError(400, '单条路线须使用 pathing/ 内的 JSON 路径');
  }
  return parts.join('/');
}

export function ruleData(value, catalog) {
  object(value, '路线规则');
  const definedProviders = new Set(['pathing-collect', 'monster-farm', 'woodcutting', 'fishing', 'cooking', 'processing', 'alchemy', 'shop', 'craft']);
  return Object.fromEntries(['directories', 'routes'].map(kind => [kind,
    Object.fromEntries(Object.entries(object(value[kind] ?? {}, '规则表')).map(([key, row]) => {
      object(row, '规则');
      const rule = {};
      if (row.candidateParties != null) {
        rule.candidateParties = [...new Set(list(row.candidateParties, '候选队伍').map(name => label(name, '队伍名')))];
      }
      if (row.disabled != null) rule.disabled = bool(row.disabled, '禁用状态');
      if (row.requiresInventoryDiff != null) {
        rule.requiresInventoryDiff = bool(row.requiresInventoryDiff, '强制背包差分');
      }
      if (row.declaredYields != null) {
        rule.declaredYields = Object.fromEntries(Object.entries(object(row.declaredYields, '声明产出')).map(([name, amount]) => [
          catalog.canonicalItemName(label(name, '物品名')), number(amount, '产出', { min: Number.MIN_VALUE }),
        ]));
      }
      if (row.quotaTag !== undefined) {
        rule.quotaTag = row.quotaTag ? label(row.quotaTag, '配额标签') : '';
        if (rule.quotaTag && !Object.hasOwn(catalog.quotaCaps, rule.quotaTag)) {
          throw new ApiError(400, `配额标签未知：${rule.quotaTag}`);
        }
      }
      if (row.providerType != null) {
        if (!definedProviders.has(row.providerType)) throw new ApiError(400, '未知路线 Provider');
        rule.providerType = row.providerType;
      }
      return [rulePath(key, kind), rule];
    }))]));
}

export function weightData(value, catalog) {
  return Object.fromEntries(Object.entries(object(value, '权重表')).map(([name, weight]) => [
    catalog.canonicalItemName(label(name, '物品名')), number(weight, '权重', { min: Number.MIN_VALUE }),
  ]));
}

// 全局工具仅修改清单中已有控件的默认值。
export function settingsData(value, settings) {
  object(value, '设置');
  const available = new Set(settings.map(setting => setting.name));
  const limits = {
    timeBudgetMinutes: [0, Infinity],
    maxMoraBudget: [0, Infinity],
    exploreRatio: [0, 1],
    nodeMatchRadius: [3, 5],
    nodeDedupWindowSec: [Number.MIN_VALUE, Infinity],
  };
  for (const key of Object.keys(value)) {
    if (!available.has(key)) throw new ApiError(400, `未知设置：${key}`);
  }
  return settings.map(setting => {
    const { name, type } = setting;
    if (!Object.hasOwn(value, name)) return setting;
    const next = value[name];
    if (type === 'checkbox') bool(next, name);
    else if (type === 'select' && !setting.options.includes(next)) {
      throw new ApiError(400, `${name}不是当前可用选项`);
    } else if (typeof next !== 'string' || next.length > 2048) {
      throw new ApiError(400, `${name}请输入文本`);
    }
    if (name === 'stopAtTime' && next !== '' && !/^(?:[01]\d|2[0-3]):[0-5]\d$/u.test(next)) {
      throw new ApiError(400, '截止时刻须使用 HH:mm 格式');
    }
    if (Object.hasOwn(limits, name)) {
      const [min, max] = limits[name];
      number(Number(next), name, { min, max });
    }
    return { ...setting, default: next };
  });
}
