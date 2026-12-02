export const NO_ORDER = "(不使用短期订单)";
export const NO_TARGET = "(不使用长期目标)";

// BGI 与配置工具共用同一套下拉列表规则。
export function syncSettingsOptions(definitions, orderNames, targetNames) {
    if (!Array.isArray(definitions)) throw Error("settings.json 应为数组");
    const choices = { orderFile: [NO_ORDER, orderNames], targetFile: [NO_TARGET, targetNames] };
    return definitions.map(entry => {
        const choice = choices[entry.name];
        if (!Array.isArray(choice)) return entry;
        const [none, names] = choice;
        const options = [none, ...[...new Set(names)].filter(name => name !== none).sort((a, b) => a.localeCompare(b, "zh-CN"))];
        return { ...entry, options, default: options.includes(entry.default) ? entry.default : none };
    });
}
