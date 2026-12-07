/**
 * SD 账户日内状态与熔断（对应策略文档第八节）
 *
 *   - 单币同时只持一笔（引擎侧另有校验）
 *   - 组合止损风险 ≤ 10% 权益
 *   - 日内亏 1.5% → 停止新开仓
 *   - 连亏 3 笔 → 暂停（默认 24 小时）
 *   - 历史回撤 10% → 停止
 *   - 日内盈利 ≥5% → 停止开新仓（盈利锁定）
 *
 * 状态按「账户 + 交易日」一条，跨日自动新建；连亏计数跨日延续。
 */
import {ShortTermSDStateModel} from "buydip_scheme";
import {sdDayKey, sdDayStart} from "./config";

const sumOpen = (trades) => ({
    risk: trades.reduce((s, t) => s + (Number(t.riskUsdt) || 0), 0),
    notional: trades.reduce((s, t) => s + (Number(t.notional) || 0), 0),
});

/**
 * 读取（或初始化）当日状态，并刷新权益/占用
 * @param {Object} params - {account, equity, cfg, openTrades}
 */
export const loadOrInitDailyState = async ({account, equity, cfg, openTrades = []}) => {
    const anchor = cfg.portfolio.dayAnchor || "UTC";
    const date = sdDayKey(Date.now(), anchor);
    const {risk, notional} = sumOpen(openTrades);

    let state = await ShortTermSDStateModel.findOne({accountId: account._id, date}).lean();

    if (!state) {
        const prev = await ShortTermSDStateModel.findOne({
            accountId: account._id,
            date: {$lt: date},
        }).sort({date: -1}).lean();

        const baseEquity = Number(equity) || Number(prev?.equityNow) || Number(account.manualEquity) || 0;
        const peak = Math.max(
            Number(prev?.peakEquity) || 0,
            Number(account.initialEquity) || 0,
            baseEquity,
        );

        state = await ShortTermSDStateModel.findOneAndUpdate(
            {accountId: account._id, date},
            {
                $setOnInsert: {
                    accountId: account._id,
                    date,
                    equityStart: baseEquity,
                    equityNow: baseEquity,
                    peakEquity: peak,
                    consecutiveLosses: Number(prev?.consecutiveLosses) || 0,
                    pausedUntil: prev?.pausedUntil || null,
                    riskUsed: risk,
                },
            },
            {upsert: true, new: true, setDefaultsOnInsert: true}
        ).lean();
    }

    // 权益与占用每轮刷新（dryRun 用模拟权益，实盘用交易所钱包）
    const equityNow = Number(equity) || Number(state.equityNow) || 0;
    const peakEquity = Math.max(Number(state.peakEquity) || 0, equityNow);
    state = await ShortTermSDStateModel.findOneAndUpdate(
        {accountId: account._id, date},
        {$set: {equityNow, peakEquity, riskUsed: risk}},
        {new: true}
    ).lean();

    return evaluateBreakers({state, cfg, equity: equityNow, openNotional: notional});
};

/**
 * 熔断判定（返回带 halted/dailyLocked 的最新状态）
 */
export const evaluateBreakers = async ({state, cfg, equity, openNotional}) => {
    const p = cfg.portfolio;
    const eq = Number(equity) || 0;
    const equityStart = Number(state.equityStart) || eq;
    const peak = Math.max(Number(state.peakEquity) || eq, eq);
    const dailyPnlPct = equityStart > 0 ? (eq - equityStart) / equityStart * 100 : 0;
    const drawdownPct = peak > 0 ? (peak - eq) / peak * 100 : 0;

    let halted = false;
    let haltReason = "";
    const now = Date.now();

    if (drawdownPct >= Number(p.maxDrawdownPct)) {
        halted = true;
        haltReason = `历史回撤 ${drawdownPct.toFixed(2)}% ≥ ${p.maxDrawdownPct}%`;
    } else if (dailyPnlPct <= -Number(p.dailyLossStopPct)) {
        halted = true;
        haltReason = `日内亏损 ${dailyPnlPct.toFixed(2)}% ≥ ${p.dailyLossStopPct}%`;
    } else if (state.pausedUntil && now < new Date(state.pausedUntil).getTime()) {
        halted = true;
        haltReason = `连亏 ${p.maxConsecutiveLosses} 笔，暂停至 ${new Date(state.pausedUntil).toISOString()}`;
    } else if (Number(state.consecutiveLosses) >= Number(p.maxConsecutiveLosses)) {
        // 兜底：只在 registerClose 写 pausedUntil 失败时用
        halted = true;
        haltReason = `连亏 ${state.consecutiveLosses} 笔`;
    }

    // 连亏暂停到期 → 清零计数，恢复
    let consecutiveLosses = Number(state.consecutiveLosses) || 0;
    let pausedUntil = state.pausedUntil || null;
    if (pausedUntil && now >= new Date(pausedUntil).getTime()) {
        pausedUntil = null;
        consecutiveLosses = 0;
        halted = false;
        haltReason = "";
    }

    const dailyLocked = dailyPnlPct >= Number(cfg.exit.dailyProfitLockPct);

    const updated = await ShortTermSDStateModel.findOneAndUpdate(
        {_id: state._id},
        {$set: {halted, haltReason, dailyLocked, consecutiveLosses, pausedUntil, peakEquity: peak, equityNow: eq}},
        {new: true}
    ).lean();

    return {
        ...updated,
        dailyPnlPct,
        drawdownPct,
        openNotional: Number(openNotional) || 0,
    };
};

/**
 * 开仓准入检查
 * @returns {{allowed:boolean, reason:string}}
 */
export const checkOpenAllowed = ({state, cfg, equity, openTrades = [], symbol, newRiskUsdt = 0, newNotional = 0}) => {
    const p = cfg.portfolio;
    const eq = Number(equity) || 0;

    if (state.halted) return {allowed: false, reason: `熔断中：${state.haltReason}`};
    if (state.dailyLocked) return {allowed: false, reason: `日内盈利已达 ${cfg.exit.dailyProfitLockPct}%，锁仓`};

    if (p.onePositionPerSymbol && openTrades.some(t => String(t.symbol).toUpperCase() === String(symbol).toUpperCase())) {
        return {allowed: false, reason: `${symbol} 已有持仓（单币只持一笔）`};
    }

    const maxOpen = Number(cfg.live?.maxOpenPositionsPerAccount);
    if (Number.isFinite(maxOpen) && maxOpen > 0 && openTrades.length >= maxOpen) {
        return {allowed: false, reason: `账户已有 ${openTrades.length} 笔持仓，达到上限 ${maxOpen} 笔`};
    }

    const {risk, notional} = sumOpen(openTrades);
    const riskCap = eq * Number(p.maxPortfolioRiskPct) / 100;
    if (risk + Number(newRiskUsdt) > riskCap + 1e-9) {
        return {allowed: false, reason: `组合风险 ${(risk + newRiskUsdt).toFixed(2)} > 上限 ${riskCap.toFixed(2)} USDT`};
    }

    const notionalCap = eq * Number(cfg.risk.maxTotalNotionalRatio);
    if (notional + Number(newNotional) > notionalCap + 1e-9) {
        return {allowed: false, reason: `总名义 ${(notional + newNotional).toFixed(2)} > 上限 ${notionalCap.toFixed(2)} USDT`};
    }

    return {allowed: true, reason: ""};
};

/**
 * 平仓后回写当日状态（盈亏、连亏、连亏暂停）
 */
export const registerClose = async ({state, pnlUsdt, cfg}) => {
    const isWin = Number(pnlUsdt) > 0;
    const consecutiveLosses = isWin ? 0 : (Number(state.consecutiveLosses) || 0) + 1;
    const maxLoss = Number(cfg.portfolio.maxConsecutiveLosses);
    const pauseHours = Number(cfg.portfolio.consecutiveLossPauseHours);

    const patch = {
        $inc: {
            realizedPnl: Number(pnlUsdt) || 0,
            trades: 1,
            wins: isWin ? 1 : 0,
            losses: isWin ? 0 : 1,
        },
        $set: {consecutiveLosses},
    };

    if (consecutiveLosses >= maxLoss) {
        patch.$set.pausedUntil = new Date(Date.now() + pauseHours * 60 * 60 * 1000);
        patch.$set.consecutiveLosses = 0;
        patch.$set.halted = true;
        patch.$set.haltReason = `连亏 ${maxLoss} 笔，暂停 ${pauseHours} 小时`;
    }

    return await ShortTermSDStateModel.findOneAndUpdate({_id: state._id}, patch, {new: true}).lean();
};

/** 当前交易日已实现盈亏占权益的百分比（用于日志/看板） */
export const dailyPnlPct = (state) => {
    const start = Number(state?.equityStart) || 0;
    if (!start) return 0;
    return (Number(state.equityNow) - start) / start * 100;
};

export const __sdDayStart = sdDayStart;
