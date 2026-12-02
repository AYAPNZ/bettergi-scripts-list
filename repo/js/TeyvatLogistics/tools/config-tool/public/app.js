const view = document.querySelector('#view');
const status = document.querySelector('#status');
const account = document.querySelector('#account');
const nav = [...document.querySelectorAll('[data-tab]')];
let data;
let pageVersion = 0;
let suggestionId = 0;
let routeSelection = 'pathing';
const openFolders = new Set(['pathing']);
const activeFile = { orders: null, targets: null };
const noneTarget = '(不使用长期目标)';
const emptyOrder = () => ({ name: '', items: [] });
const emptyTarget = () => ({ name: '', groups: [] });

// 用 DOM 节点显示本地文件中的名称和日志，配置内容不会当成页面标记执行。
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value == null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'dataset') Object.assign(node.dataset, value);
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else if (['value', 'checked', 'open', 'readOnly'].includes(key)) node[key] = value;
    else node.setAttribute(key, value === true ? '' : value);
  }
  node.append(...children.flat().filter(child => child != null));
  return node;
}

function message(text, kind = '') {
  status.textContent = text;
  status.dataset.kind = kind;
}

async function api(path, method = 'GET', value) {
  const response = await fetch('/api' + path, {
    method,
    headers: value === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: value === undefined ? undefined : JSON.stringify(value),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || '请求失败');
  return result;
}

function button(text, action, kind = '') {
  return el('button', {
    type: 'button',
    class: ['button', kind].filter(Boolean).join(' '),
    onclick: async event => {
      const control = event.currentTarget;
      control.disabled = true;
      try { await action(event); }
      catch (error) { message(error.message, 'error'); }
      finally { control.disabled = false; }
    },
  }, text);
}

function field(label, control, extra = '') {
  return el('label', { class: 'field ' + extra }, label, control);
}
function input(value = '', props = {}) { return el('input', { value, ...props }); }
function check(text, checked) {
  const control = input('', { type: 'checkbox', checked });
  return { control, node: el('label', { class: 'check' }, control, text) };
}
function select(options, current) {
  const node = el('select');
  for (const item of options) {
    const [value, name] = Array.isArray(item) ? item : [item, item];
    node.append(el('option', { value }, name));
  }
  if (current != null) node.value = current;
  return node;
}
function panel(title, content, actions) {
  return el('section', { class: 'panel' },
    el('div', { class: 'panel-title' }, el('h2', {}, title), actions), content);
}
function title(text, info) { return el('header', { class: 'page-head' }, el('h1', {}, text), el('p', {}, info)); }
function empty(text) { return el('p', { class: 'empty' }, text); }
function tag(text, alert = false) { return el('span', { class: alert ? 'tag alert' : 'tag' }, text); }
function toolbar(...children) { return el('div', { class: 'toolbar' }, children); }
function formatted(value) { return Number.isFinite(value) ? Number(value.toFixed(2)).toLocaleString('zh-CN') : '—'; }
function timestamp(value) { return value ? new Date(value).toLocaleString('zh-CN') : '—'; }
function yieldsText(value) {
  return Object.entries(value || {}).map(([name, number]) => `${name} × ${formatted(number)}`).join('、') || '—';
}

function cooldownText(rule) {
  if (rule?.type === 'rolling') return `${formatted(rule.ms / 3600000)} 小时`;
  if (rule?.type === 'daily_reset') {
    return rule.count === 1 ? `每日 ${rule.hour}:00` : `第 ${rule.count} 个 ${rule.hour}:00`;
  }
  return rule?.type === 'relogin' ? '重登刷新' : '冷却未知';
}

function itemMeta(item) {
  return item ? `${item.tab || '页签未知'} · ${cooldownText(item.cooldown)} · 上限 ${item.cap == null ? '不限' : formatted(item.cap)}` : '';
}

// 同一输入支持中文子串、拼音及首字母，键盘方向键可直接选中。
function itemChoice(current = '') {
  const id = 'item-options-' + ++suggestionId;
  const control = input(current, {
    role: 'combobox', 'aria-controls': id, 'aria-expanded': 'false', 'aria-autocomplete': 'list',
    placeholder: '中文、拼音或首字母', autocomplete: 'off',
  });
  const meta = el('small', { class: 'item-meta' });
  const list = el('div', { id, class: 'suggestions', role: 'listbox', hidden: true });
  let matches = [];
  let index = -1;
  function updateMeta() {
    meta.textContent = itemMeta(data.items.find(item => item.name === control.value));
  }
  function close() {
    list.hidden = true;
    control.setAttribute('aria-expanded', 'false');
    control.removeAttribute('aria-activedescendant');
  }
  function choose(item) {
    control.value = item.name;
    updateMeta();
    close();
  }
  function update() {
    updateMeta();
    const query = control.value.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f\s']/gu, '');
    if (!query) { close(); return; }
    const results = [];
    for (const item of data.items) {
      const terms = [item, ...item.aliases].flatMap(entry => [entry.name.toLowerCase(), entry.pinyin, entry.initials]);
      const score = terms.includes(query) ? 3 : terms.some(term => term.startsWith(query)) ? 2 :
        terms.some(term => term.includes(query)) ? 1 : 0;
      if (score) results.push({ item, score });
    }
    matches = results.sort((a, b) => b.score - a.score).slice(0, 12).map(result => result.item);
    index = -1;
    list.replaceChildren(...matches.map((item, place) => el('div', {
      role: 'option', id: `${id}-${place}`, 'aria-selected': 'false',
      onpointerdown: event => event.preventDefault(), onclick: () => choose(item),
    }, el('b', {}, item.name), el('small', {}, itemMeta(item)))));
    list.hidden = matches.length === 0;
    control.setAttribute('aria-expanded', String(!list.hidden));
    control.removeAttribute('aria-activedescendant');
  }
  control.addEventListener('input', update);
  control.addEventListener('focus', update);
  control.addEventListener('blur', close);
  control.addEventListener('keydown', event => {
    if (event.key === 'Escape') close();
    if (list.hidden) return;
    if (event.key === 'Enter' && index >= 0) { event.preventDefault(); choose(matches[index]); }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    index = event.key === 'ArrowDown' ? (index + 1) % matches.length :
      (index <= 0 ? matches.length - 1 : index - 1);
    [...list.children].forEach((node, place) => node.setAttribute('aria-selected', String(place === index)));
    control.setAttribute('aria-activedescendant', list.children[index].id);
    list.children[index].scrollIntoView({ block: 'nearest' });
  });
  updateMeta();
  return { control, node: el('div', { class: 'item-choice' }, field('物品', control), meta, list) };
}

function optionalNumber(control) {
  return control.value.trim() === '' ? undefined : Number(control.value);
}

function requiredNumber(control, label) {
  const value = optionalNumber(control);
  if (value === undefined || !Number.isFinite(value)) throw new Error(`请填写${label}`);
  return value;
}

function itemRows(mode, items) {
  const list = el('div');
  const rows = [];
  function add(item = {}) {
    const choice = itemChoice(item.item);
    const amount = input(item.quantity ?? item.target ?? item.weight ?? '', { type: 'number', min: 0, step: 'any' });
    const weight = input(item.weight ?? '', { type: 'number', min: 0, step: 'any' });
    const priority = input(item.priority ?? item.minKeepCount ?? '', { type: 'number' });
    const expand = check('展开配方', item.expandRecipe);
    const amountName = { orders: '净增数量', targets: '维持数量', weights: '覆写权重', route: '预计产出' }[mode];
    const remove = button('移除', () => { node.remove(); rows.splice(rows.indexOf(row), 1); }, 'danger');
    const rowClass = mode === 'targets' ? 'target' : (mode === 'orders' ? '' : 'weight');
    const node = el('div', { class: `item-row ${rowClass}` }, choice.node, field(amountName, amount),
      mode === 'orders' || mode === 'targets' ? field('权重', weight) : null,
      mode === 'orders' ? field('优先级', priority) : mode === 'targets' ? field('保留数量', priority) : null,
      remove, mode === 'orders' ? expand.node : null);
    const row = () => {
      const name = choice.control.value.trim();
      if (!name) throw new Error('请填写物品名称或移除空行');
      const value = requiredNumber(amount, amountName);
      if (mode === 'orders') return { item: name, quantity: value, weight: optionalNumber(weight), priority: optionalNumber(priority), expandRecipe: expand.control.checked };
      if (mode === 'targets') return { item: name, target: value, weight: optionalNumber(weight), minKeepCount: optionalNumber(priority) };
      return [name, value];
    };
    rows.push(row);
    list.append(node);
  }
  items.forEach(item => add(item));
  return { node: el('div', { class: 'stack' }, list, toolbar(button('添加物品', () => add()))), values: () => rows.map(read => read()) };
}

function groupRows(groups) {
  const list = el('div', { class: 'stack' });
  const rows = [];
  function add(group = { items: [] }) {
    const name = input(group.name, { placeholder: '例如 常用烹饪原料' });
    const priority = input(group.priority ?? 0, { type: 'number' });
    const ratio = input(group.minKeepRatio ?? 0, { type: 'number', min: 0, max: 1, step: '.05' });
    const items = itemRows('targets', group.items || []);
    const node = el('section', { class: 'group' }, el('div', { class: 'inline' },
      field('组名', name, 'grow'), field('优先级', priority), field('最低保留比例（0–1）', ratio),
      button('移除组', () => { node.remove(); rows.splice(rows.indexOf(row), 1); }, 'danger')), items.node);
    const row = () => ({
      id: group.id, name: name.value.trim(), priority: optionalNumber(priority) ?? 0,
      minKeepRatio: optionalNumber(ratio) ?? 0, items: items.values(),
    });
    list.append(node);
    rows.push(row);
  }
  groups.forEach(group => add(group));
  return { node: el('div', { class: 'stack' }, list, toolbar(button('添加目标组', () => add()))), values: () => rows.map(read => read()) };
}

function table(headers, rows, fallback = '暂无记录') {
  if (!rows.length) return empty(fallback);
  return el('div', { class: 'table-wrap' }, el('table', {},
    el('thead', {}, el('tr', {}, headers.map(header => el('th', { scope: 'col' }, header)))),
    el('tbody', {}, rows.map(row => el('tr', {}, row.map(value => el('td', {}, value ?? '—')))))));
}

function previewResult(result) {
  const { shortTerm, safetyFloors, truncations, problems, needsScan } = result;
  const lines = [
    ...Object.entries(safetyFloors || {}).map(([item, floor]) => `${item}最低保留 ${floor}`),
    ...(truncations || []).map(entry => entry.message || entry.reason || JSON.stringify(entry)),
    ...(problems || []).map(entry => entry.message || String(entry)),
    ...(needsScan?.length ? [`需先校准 ${needsScan.join('、')}`] : []),
  ];
  return panel('配方与库存预览', el('div', { class: 'stack' },
    table(['需求物品', '有效数量', '来源', '用于'], (shortTerm || []).map(row => [
      row.item, formatted(row.need ?? row.quantity), row.source === 'recipe-expanded' ? '前置原料' : '短期订单', row.forItem,
    ]), '当前没有可执行的净增需求'),
    lines.length ? el('ul', { class: 'callout' }, lines.map(line => el('li', {}, line))) : null));
}

// 订单和长期目标共用文件管理，方案编辑和保存均使用结构化表单。
async function collectionPage(kind) {
  const orders = kind === 'orders';
  const wording = orders ? '订单' : '目标';
  const { names } = await api('/' + kind);
  const selected = names.includes(activeFile[kind]) ? activeFile[kind] : null;
  const stored = selected ? await api(`/${kind}/${encodeURIComponent(selected)}`) : (orders ? emptyOrder() : emptyTarget());
  const menu = select([['', '新建' + wording], ...names], selected || '');
  menu.addEventListener('change', () => { activeFile[kind] = menu.value || null; render(); });
  const fileName = input(selected || '', { placeholder: '例如 default', maxlength: 80, readOnly: Boolean(selected) });
  const display = input(stored.name, { placeholder: wording + '显示名称' });
  const rows = orders ? itemRows('orders', stored.items || []) : groupRows(stored.groups || []);
  const preview = el('div');
  const getName = () => {
    const file = fileName.value.trim();
    if (!file) throw new Error(`请填写${wording}文件名`);
    return file;
  };
  const draft = () => ({
    name: display.value.trim() || getName(),
    [orders ? 'items' : 'groups']: rows.values(),
  });
  const actions = [button('保存' + wording, async () => {
    const name = getName();
    if (!selected && names.some(entry => entry.toLowerCase() === name.toLowerCase())) {
      throw new Error('该文件名已存在，请从已保存列表打开');
    }
    await api(`/${kind}/${encodeURIComponent(name)}`, 'PUT', draft());
    activeFile[kind] = name;
    await render();
    message(`${wording}已保存。可同步 BetterGI 下拉列表。`, 'ok');
  }, 'primary')];
  if (selected) actions.push(button('删除' + wording, async () => {
    if (!window.confirm(`删除${wording}文件「${selected}」？`)) return;
    await api(`/${kind}/${encodeURIComponent(selected)}`, 'DELETE', {});
    activeFile[kind] = null;
    await render();
    message(wording + '已删除', 'ok');
  }, 'danger'));
  if (orders) {
    const targets = await api('/targets');
    const configured = data.settings.find(setting => setting.name === 'targetFile')?.default;
    const targetFile = select([[noneTarget, '不关联长期目标'], ...targets.names], targets.names.includes(configured) ? configured : noneTarget);
    actions.push(field('预览使用的保留线', targetFile), button('预览配方展开', async () => {
      const result = await api(`/orders/${encodeURIComponent(fileName.value.trim() || '预览')}/preview-expand`, 'POST', {
        order: draft(), account: account.value.trim() || '默认账户', targetFile: targetFile.value,
      });
      preview.replaceChildren(previewResult(result));
      message('配方展开与库存校验已更新', 'ok');
    }));
  }
  return [
    title(orders ? '短期订单' : '长期维持目标', orders
      ? '按净增数量采办。本账户的履约进度可在状态页查看。'
      : '设定持续补货的数量及配方可用库存的最低保留线。'),
    panel(`编辑${wording}`, el('div', { class: 'stack' },
      el('div', { class: 'inline' }, field(`打开已保存${wording}`, menu, 'grow'), field('文件名', fileName, 'grow'),
        field('显示名称', display, 'grow')), rows.node, toolbar(...actions))),
    preview,
  ];
}


const providerOptions = [
  ['', '（继承默认）'],
  ['pathing-collect', 'pathing-collect · 采集追踪'],
  ['monster-farm', 'monster-farm · 魔物讨伐'],
  ['woodcutting', 'woodcutting · 伐木（Phase 2 预留）'],
  ['fishing', 'fishing · 钓鱼（Phase 2 预留）'],
  ['cooking', 'cooking · 烹饪（Phase 3 预留）'],
  ['processing', 'processing · 加工（Phase 3 预留）'],
  ['alchemy', 'alchemy · 合成（Phase 3 预留）'],
  ['shop', 'shop · 商店（Phase 3 预留）'],
];

function triStateSelect(current) {
  const value = current === true ? 'true' : current === false ? 'false' : '';
  const node = select([['', '继承上级 / 默认'], ['true', '强制开启'], ['false', '强制关闭']], value);
  return { node, read: () => node.value === '' ? undefined : node.value === 'true' };
}

function partyEditor(partyConfig, onSaved) {
  const list = el('div', { class: 'stack' });
  const rows = [];
  const defaultSelect = select([['', '（未指定默认队伍）']], partyConfig.defaultParty || '');
  const retry = check('切队失败时传送七天神像重试一次', partyConfig.retryAtStatue === true);

  function refreshDefaultOptions() {
    const prev = defaultSelect.value;
    const names = rows.map(r => r.nameControl.value.trim()).filter(Boolean);
    defaultSelect.replaceChildren(
      el('option', { value: '' }, '（未指定默认队伍）'),
      ...names.map(name => el('option', { value: name }, name)),
    );
    defaultSelect.value = names.includes(prev) ? prev : '';
  }

  function add(party = { name: '', members: [] }) {
    const nameControl = input(party.name || '', { placeholder: '游戏内编队名，例如 迪希雅冷鲜肉' });
    const membersControl = input((party.members || []).join('，'), { placeholder: '成员名（逗号分隔，用于启动识别当前队）' });
    nameControl.addEventListener('input', refreshDefaultOptions);
    const remove = button('移除', () => {
      node.remove();
      rows.splice(rows.indexOf(entry), 1);
      refreshDefaultOptions();
    }, 'danger');
    const node = el('div', { class: 'inline summary-row' },
      field('队伍名', nameControl, 'grow'),
      field('队伍成员（可选）', membersControl, 'grow'),
      remove);
    const entry = {
      nameControl,
      read: () => {
        const name = nameControl.value.trim();
        if (!name) throw new Error('队伍名不能为空');
        const members = membersControl.value.split(/[,，、;\s]+/u).map(s => s.trim()).filter(Boolean);
        return { name, members };
      },
    };
    rows.push(entry);
    list.append(node);
    refreshDefaultOptions();
  }

  (partyConfig.parties || []).forEach(add);
  defaultSelect.value = partyConfig.defaultParty || '';

  return panel('游戏内队伍清单', el('div', { class: 'stack' },
    el('div', { class: 'inline' }, field('默认采集队伍', defaultSelect, 'grow'), retry.node),
    list,
    toolbar(
      button('添加队伍', () => add()),
      button('保存队伍配置', async () => {
        const payload = {
          defaultParty: defaultSelect.value,
          retryAtStatue: retry.control.checked,
          parties: rows.map(r => r.read()),
        };
        await api('/parties', 'PUT', payload);
        await onSaved();
        message('队伍配置已保存', 'ok');
      }, 'primary'),
    )));
}

async function routesPage() {
  const [partyConfig, routeRules, treeData] = await Promise.all([
    api('/parties'), api('/route-rules'), api('/pathing/tree'),
  ]);
  const routeById = new Map((treeData.routes || []).map(r => [r.routeId, r]));
  const partyNames = (partyConfig.parties || []).map(p => p.name);
  const quotaOptions = [['', '（不限 / 继承）'], ...Object.entries(data.quotaCaps || {}).map(([k, v]) => [k, `${k}（每日 ${v}）`])];
  const detailHost = el('div', { class: 'stack' });
  const treeHost = el('div', { class: 'tree' });

  function renderTreeNode(node, isRoot = false) {
    if (node.type === 'route') {
      const info = routeById.get(node.id);
      const badges = [];
      if (info?.disabled) badges.push(tag('禁用', true));
      else if (info && !info.candidateParties?.length) badges.push(tag('缺队', true));
      if (info?.requiresInventoryDiff) badges.push(tag('差分'));
      return el('button', {
        type: 'button',
        class: 'node',
        'aria-pressed': String(routeSelection === node.id),
        onclick: () => { routeSelection = node.id; drawTree(); drawDetail(); },
      }, node.name, ...badges);
    }
    const details = el('details', { class: isRoot ? 'root' : '', open: openFolders.has(node.id) });
    details.addEventListener('toggle', () => {
      if (details.open) openFolders.add(node.id);
      else openFolders.delete(node.id);
    });
    const rule = routeRules.directories?.[node.id];
    const badges = [tag(`${node.routeCount} 条`)];
    if (rule?.candidateParties?.length) badges.push(tag(rule.candidateParties.join('/')));
    if (rule?.disabled) badges.push(tag('禁用', true));
    const trigger = el('button', {
      type: 'button',
      class: 'node',
      'aria-pressed': String(routeSelection === node.id),
      onclick: event => { event.preventDefault(); routeSelection = node.id; drawTree(); drawDetail(); },
    }, node.name, ...badges);
    details.append(el('summary', {}, trigger), ...(node.children || []).map(child => renderTreeNode(child)));
    return details;
  }

  function drawTree() {
    treeHost.replaceChildren(treeData.tree ? renderTreeNode(treeData.tree, true) : empty('pathing/ 目录为空'));
  }

  function drawDetail() {
    const isRoute = routeById.has(routeSelection);
    const kind = isRoute ? 'routes' : 'directories';
    const currentRule = routeRules[kind]?.[routeSelection] || {};
    const effective = isRoute ? routeById.get(routeSelection) : null;

    const useCustomParties = check('在此层级显式指派候选队伍（不勾选则继承上级）', Array.isArray(currentRule.candidateParties));
    const partyChecks = partyNames.map(name => ({
      name, ...check(name, (currentRule.candidateParties || []).includes(name)),
    }));
    const partyBox = el('div', { class: 'toolbar' },
      partyChecks.length ? partyChecks.map(p => p.node) : empty('请先在上方添加至少一支游戏内队伍'));
    const syncPartyBox = () => {
      partyChecks.forEach(p => { p.control.disabled = !useCustomParties.control.checked; });
    };
    useCustomParties.control.addEventListener('change', syncPartyBox);
    syncPartyBox();

    const disabledSel = triStateSelect(currentRule.disabled);
    const diffSel = triStateSelect(currentRule.requiresInventoryDiff);
    const quotaSel = select(quotaOptions, currentRule.quotaTag ?? '');
    const providerSel = select(providerOptions, currentRule.providerType ?? '');
    const declaredRows = itemRows('route', Object.entries(currentRule.declaredYields || {}).map(([item, quantity]) => ({ item, quantity })));

    const summary = effective
      ? el('div', { class: 'callout' },
        `生效结果：队伍 [${(effective.candidateParties || []).join(' / ') || '未指派'}] · `,
        `状态 ${effective.disabled ? '禁用' : '启用'} · `,
        `计量 ${effective.requiresInventoryDiff ? '背包差分' : '拾取器'}`,
        effective.autoRequiresInventoryDiff ? '（含自动检测特殊动作）' : '',
        ` · 先验产出 ${yieldsText(effective.declaredYields ?? effective.priorYields)} · 节点 ${effective.waypointCount}`)
      : el('p', { class: 'muted' }, '此处保存的规则会自动继承给该目录下的所有子文件夹和路线；单条路线可再单独覆写。');

    const saveRule = async removeRule => {
      const next = {
        directories: { ...(routeRules.directories || {}) },
        routes: { ...(routeRules.routes || {}) },
      };
      if (removeRule) {
        delete next[kind][routeSelection];
      } else {
        const rule = {};
        if (useCustomParties.control.checked) {
          rule.candidateParties = partyChecks.filter(p => p.control.checked).map(p => p.name);
        }
        const dis = disabledSel.read();
        if (dis !== undefined) rule.disabled = dis;
        const diff = diffSel.read();
        if (diff !== undefined) rule.requiresInventoryDiff = diff;
        if (quotaSel.value) rule.quotaTag = quotaSel.value;
        else if (currentRule.quotaTag) rule.quotaTag = '';
        if (providerSel.value) rule.providerType = providerSel.value;
        const yieldsList = declaredRows.values();
        if (yieldsList.length) rule.declaredYields = Object.fromEntries(yieldsList);
        if (Object.keys(rule).length === 0) delete next[kind][routeSelection];
        else next[kind][routeSelection] = rule;
      }
      await api('/route-rules', 'PUT', next);
      await render();
      message(removeRule ? '已清除当前节点覆写规则' : '路线指派规则已保存', 'ok');
    };

    detailHost.replaceChildren(panel(isRoute ? '单条路线覆写' : '目录层级指派', el('div', { class: 'stack' },
      el('div', { class: 'route-id' }, el('strong', {}, routeSelection)),
      summary,
      useCustomParties.node,
      partyBox,
      el('div', { class: 'settings-grid' },
        field('禁用开关', disabledSel.node),
        field('强制背包差分', diffSel.node),
        field('每日配额标签', quotaSel),
        field('Provider 类型', providerSel)),
      el('div', { class: 'stack' }, el('h3', {}, '声明产出覆写（可选，留空沿用文件名/实测学习）'), declaredRows.node),
      toolbar(
        button('保存此规则', () => saveRule(false), 'primary'),
        Object.keys(currentRule).length ? button('清除当前层级覆写', () => saveRule(true), 'danger') : null,
      ))));
  }

  drawTree();
  drawDetail();

  const problemPanel = treeData.problems?.length
    ? panel(`路线解析提示（${treeData.problems.length}）`,
      el('ul', { class: 'callout' }, treeData.problems.map(p => el('li', {}, `${p.relPath}：${p.message}`))))
    : null;

  return [
    title('队伍与路线指派', '维护游戏内编队，并按 pathing/ 目录树批量指派单支或多支候选队伍（子目录自动继承，单路线可覆写）。'),
    partyEditor(partyConfig, render),
    el('div', { class: 'layout-two' },
      panel(`pathing/ 目录树（共 ${treeData.routes?.length || 0} 条路线）`, treeHost),
      detailHost),
    problemPanel,
  ].filter(Boolean);
}

async function dashboardPage() {
  const acc = account.value.trim() || '默认账户';
  const state = await api(`/accounts/${encodeURIComponent(acc)}/state`);
  const nowMs = Date.now();
  const invEntries = Object.entries(state.inventory || {});
  const spatial = (state.cooldowns?.self?.spatialNodes || []).filter(n => n.readyAtMs > nowMs);
  const routeCds = (state.cooldowns?.self?.routes || []).filter(r => r.readyAtMs > nowMs);
  const learningRows = [];
  for (const [routeId, versions] of Object.entries(state.routeLearning || {})) {
    for (const [hash, stats] of Object.entries(versions || {})) {
      learningRows.push({ routeId, hash, stats });
    }
  }
  const isolatedCount = learningRows.filter(r => r.stats.isolatedUntilMs > nowMs).length;
  const orderEntries = Object.entries(state.orderProgress || {});

  const metrics = el('div', { class: 'metrics' },
    el('div', { class: 'metric' }, el('small', {}, '缓存库存物品'), el('strong', {}, String(invEntries.length))),
    el('div', { class: 'metric' }, el('small', {}, '冷却中空间点位'), el('strong', {}, String(spatial.length))),
    el('div', { class: 'metric' }, el('small', {}, '已学习路线版本'), el('strong', {}, String(learningRows.length))),
    el('div', { class: 'metric' }, el('small', {}, '隔离中的异常路线'), el('strong', {}, String(isolatedCount))),
    el('div', { class: 'metric' }, el('small', {}, '平均换队耗时'),
      el('strong', {}, state.costs?.partySwitchEwmaMs ? `${(state.costs.partySwitchEwmaMs / 1000).toFixed(1)}s` : '默认')),
  );

  const orderPanel = panel('短期订单履约进度', table(
    ['订单 ID', '已交付数量', '更新时间', '操作'],
    orderEntries.map(([orderId, progress]) => [
      orderId,
      yieldsText(progress.completed),
      timestamp(progress.updatedAt),
      button('重置进度', async () => {
        if (!window.confirm(`重置订单「${orderId}」的已交付进度？`)) return;
        await api(`/accounts/${encodeURIComponent(acc)}/reset-order`, 'POST', { orderId });
        await render();
        message('订单进度已重置', 'ok');
      }, 'danger'),
    ]),
    '该账户暂无进行中的订单进度',
  ));

  const quotaUsed = state.dailyQuota?.used || {};
  const quotaPanel = panel(`每日配额（刷新日：${state.dailyQuota?.dayKey || '未记录'}）`, table(
    ['配额类型', '已消耗', '每日上限'],
    Object.entries(data.quotaCaps || {}).map(([key, cap]) => [key, formatted(quotaUsed[key] || 0), formatted(cap)]),
  ));

  const learningList = learningRows.length
    ? el('div', { class: 'record-list' }, learningRows.map(({ routeId, hash, stats }) => {
      const isolated = stats.isolatedUntilMs > nowMs;
      const nodeEntries = Object.entries(stats.nodeYieldEwma || {});
      return el('details', {},
        el('summary', {},
          el('strong', {}, routeId),
          tag(`样本 ${stats.sampleCount || 0}`),
          tag(`耗时 ${stats.durationExecEwmaMs ? (stats.durationExecEwmaMs / 1000).toFixed(1) + 's' : '—'}`),
          tag(`成功率 ${stats.successRateEwma != null ? Math.round(stats.successRateEwma * 100) + '%' : '—'}`),
          isolated ? tag(`已隔离至 ${timestamp(stats.isolatedUntilMs)}`, true) : null),
        el('div', { class: 'stack' },
          el('div', {}, `整路实测产出：${yieldsText(stats.routeYieldEwma)}`),
          stats.isolationReason ? el('div', { class: 'callout' }, `隔离原因：${stats.isolationReason}`) : null,
          nodeEntries.length ? table(
            ['节点 ID', '坐标', '采样次数', '节点均值产出'],
            nodeEntries.map(([id, n]) => [id, `${n.mapName || 'Teyvat'} (${formatted(n.x)}, ${formatted(n.y)})`, n.sampleCount, yieldsText(n.yields)]),
          ) : el('small', { class: 'muted' }, '暂无节点级坐标归因记录（可能为背包差分路线）'),
          toolbar(
            isolated ? button('解除隔离', async () => {
              await api(`/accounts/${encodeURIComponent(acc)}/reset-route`, 'POST', { routeId, contentHash: hash, action: 'release' });
              await render();
              message('已解除路线隔离', 'ok');
            }) : null,
            button('重置学习数据', async () => {
              if (!window.confirm(`清空路线「${routeId}」的学习统计？`)) return;
              await api(`/accounts/${encodeURIComponent(acc)}/reset-route`, 'POST', { routeId, contentHash: hash, action: 'reset' });
              await render();
              message('路线学习数据已重置', 'ok');
            }, 'danger'),
          )));
    }))
    : empty('该账户尚无路线实测学习记录');

  const cooldownPanel = panel('冷却中的点位与路线', el('div', { class: 'stack' },
    table(['地图', '坐标', '刷新组', '来源路线', '就绪时间'],
      spatial.slice(0, 100).map(n => [n.mapName, `(${formatted(n.x)}, ${formatted(n.y)})`, n.resourceGroup, n.routeId, timestamp(n.readyAtMs)]),
      '当前无冷却中的空间点位'),
    routeCds.length ? table(['路线', '刷新组', '就绪时间'],
      routeCds.map(r => [r.routeId, r.resourceGroup, timestamp(r.readyAtMs)])) : null,
  ));

  const inventoryPanel = panel('缓存背包库存', table(
    ['物品', '数量', '可信状态', '最近观测时间'],
    invEntries.sort((a, b) => a[0].localeCompare(b[0], 'zh-CN')).map(([item, rec]) => [
      item, rec?.count == null ? '未知' : formatted(rec.count),
      rec?.status === 'known' ? '扫描确认' : rec?.status === 'projected' ? '采集推算' : '未知',
      timestamp(rec?.observedAtMs),
    ]),
    '暂无缓存库存（在 BetterGI 运行一次校准或调度后自动更新）',
  ));

  return [
    title(`路线效率与账户状态 · ${acc}`, '查看每条路线的实测耗时、节点产出、异常隔离状态、空间点位冷却与订单进度。'),
    metrics,
    orderPanel,
    panel('路线实测学习看板', learningList),
    quotaPanel,
    cooldownPanel,
    inventoryPanel,
  ];
}

async function settingsPage() {
  const weights = await api('/weights');
  const weightRows = itemRows('weights', Object.entries(weights || {}).map(([item, weight]) => ({ item, weight })));

  const controls = new Map();
  const grid = el('div', { class: 'settings-grid' });
  for (const setting of data.settings || []) {
    if (setting.type === 'checkbox') {
      const box = check(setting.label || setting.name, setting.default === true);
      controls.set(setting.name, () => box.control.checked);
      grid.append(box.node);
    } else if (setting.type === 'select') {
      const sel = select(setting.options || [], setting.default);
      controls.set(setting.name, () => sel.value);
      grid.append(field(setting.label || setting.name, sel));
    } else {
      const inp = input(setting.default ?? '');
      controls.set(setting.name, () => inp.value);
      grid.append(field(setting.label || setting.name, inp));
    }
  }

  return [
    title('权重与全局设置', '调整多物品混合调度时的物品价值权重，以及 BetterGI settings.json 的默认参数。'),
    panel('全局默认设置（写入 settings.json）', el('div', { class: 'stack' },
      grid,
      toolbar(
        button('保存全局设置', async () => {
          const payload = Object.fromEntries([...controls].map(([k, read]) => [k, read()]));
          data.settings = await api('/settings', 'PUT', payload);
          message('全局默认设置已保存到 settings.json', 'ok');
        }, 'primary'),
        button('同步订单与目标下拉列表', async () => {
          data.settings = await api('/sync-settings', 'POST', {});
          await render();
          message('已将 local/orders 与 local/targets 同步到 settings.json', 'ok');
        }),
      ))),
    panel('物品自定义权重覆写（local/weights.json）', el('div', { class: 'stack' },
      el('small', { class: 'muted' }, '默认分类权重参考：' + Object.entries(data.defaultWeights?.categories || {})
        .map(([k, v]) => `${k}=${v}`).join(' · ')),
      weightRows.node,
      toolbar(button('保存权重覆写', async () => {
        const next = Object.fromEntries(weightRows.values());
        await api('/weights', 'PUT', next);
        message('自定义权重已保存', 'ok');
      }, 'primary')))),
  ];
}

function currentTab() {
  const hash = (window.location.hash || '#orders').slice(1);
  return ['orders', 'targets', 'routes', 'dashboard', 'settings'].includes(hash) ? hash : 'orders';
}

async function render() {
  const version = ++pageVersion;
  const tab = currentTab();
  nav.forEach(link => link.setAttribute('aria-current', link.dataset.tab === tab ? 'page' : 'false'));
  view.setAttribute('aria-busy', 'true');
  try {
    const builders = {
      orders: () => collectionPage('orders'),
      targets: () => collectionPage('targets'),
      routes: () => routesPage(),
      dashboard: () => dashboardPage(),
      settings: () => settingsPage(),
    };
    const nodes = await builders[tab]();
    if (version !== pageVersion) return;
    view.replaceChildren(...nodes);
  } catch (error) {
    if (version !== pageVersion) return;
    message(error.message || '加载失败', 'error');
    view.replaceChildren(panel('加载失败', empty(error.message || '请确认本地配置服务正在运行')));
  } finally {
    if (version === pageVersion) view.setAttribute('aria-busy', 'false');
  }
}

async function init() {
  try {
    data = await api('/bootstrap');
    const list = document.querySelector('#accounts');
    list.replaceChildren(...(data.accounts || []).map(name => el('option', { value: name })));
    account.value = data.settings?.find(s => s.name === 'accountName')?.default || data.accounts?.[0] || '默认账户';
    account.addEventListener('change', () => {
      if (['dashboard', 'orders'].includes(currentTab())) render();
    });
    document.querySelector('#sync').addEventListener('click', async () => {
      try {
        data.settings = await api('/sync-settings', 'POST', {});
        message('已同步 BetterGI 下拉列表', 'ok');
        if (currentTab() === 'settings') render();
      } catch (error) {
        message(error.message, 'error');
      }
    });
    window.addEventListener('hashchange', render);
    message(`已加载 ${data.items?.length || 0} 项物品目录`, 'ok');
    await render();
  } catch (error) {
    message('初始化失败：' + (error.message || error), 'error');
    view.setAttribute('aria-busy', 'false');
  }
}

init();
