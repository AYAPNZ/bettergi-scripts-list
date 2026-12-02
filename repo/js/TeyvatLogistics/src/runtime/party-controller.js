// 角色探测只用于确认已经在用的队伍。同成员的多个预设无法据此区分。
export function createPartyController({ host, config, isCancelled, now = Date.now, warn = () => {} }) {
    const parties = Array.isArray(config.parties) ? config.parties : [];
    let currentParty = null;
    function partyKey(members) {
        return JSON.stringify(Array.from(members || [], name => String(name).trim()).filter(Boolean).sort());
    }
    function succeeded(value) {
        return value === true || value?.success === true || value?.Success === true;
    }
    return {
        get currentParty() { return currentParty; },
        async detect() {
            if (isCancelled() || !parties.some(party => party.members?.length)) return;
            try {
                await host.genshin.returnMainUi();
                if (isCancelled()) return;
                const observed = partyKey(await host.getAvatars());
                const matches = parties.filter(party => party.members?.length && partyKey(party.members) === observed);
                currentParty = matches.length === 1 ? matches[0].name : null;
            } catch (error) { if (!isCancelled()) warn("当前队伍识别失败：" + (error?.message || error)); }
        },
        async ensure(candidateParties, canRetry = () => true) {
            if (candidateParties.includes(currentParty)) return { ok: true, switched: false, switchMs: 0 };
            const name = candidateParties[0];
            if (!name || isCancelled()) return { ok: false, switched: false, switchMs: 0, party: name };
            const started = now();
            async function attempt() {
                if (isCancelled()) return false;
                try { return succeeded(await host.genshin.switchParty(name)); }
                catch (error) {
                    if (!isCancelled()) warn(`切换队伍「${name}」失败：${error?.message || error}`);
                    return false;
                }
            }
            let ok = await attempt();
            if (!ok && config.retryAtStatue === true && !isCancelled() && canRetry()) {
                try {
                    await host.genshin.tpToStatueOfTheSeven();
                    if (canRetry()) ok = await attempt();
                } catch (error) { if (!isCancelled()) warn("回神像切队失败：" + (error?.message || error)); }
            }
            currentParty = ok ? name : null;
            return { ok, switched: ok, switchMs: Math.max(0, now() - started), party: name };
        },
    };
}
