/**
 * SD 运维接口（只读状态 + 手动跑一轮）
 * 只暴露给内部运维，不涉及前端下单配置。
 */
import {formatResponse} from "../../dataUtils/formatResponse";
import {ShortTermSDConfigModel, ShortTermSDStateModel, ShortTermSDTradeModel, ShortTermSDSignalModel} from "buydip_scheme";
import {loadSDConfig, loadSDAccounts, sdDayKey} from "../../dataUtils/shortTermSD/config";
import {triggerSDTick} from "../../dataUtils/shortTermSD/scheduler";

export const getSDStatus = async (req, res) => {
    try {
        const cfg = await loadSDConfig();
        const accounts = await loadSDAccounts();
        const date = sdDayKey(Date.now(), cfg.portfolio.dayAnchor);
        const openTrades = await ShortTermSDTradeModel.find({status: "open"}).lean();
        const states = await ShortTermSDStateModel.find({date}).lean();
        const signals = await ShortTermSDSignalModel.find({}).sort({barTime: -1}).limit(20).lean();
        const closedToday = await ShortTermSDTradeModel.find({
            status: "closed",
            exitTime: {$gte: new Date(Date.now() - 24 * 3600 * 1000)},
        }).sort({exitTime: -1}).limit(20).lean();

        return formatResponse(res, 200, 0, {
            enabled: cfg.enabled,
            dryRun: cfg.dryRun,
            date,
            accounts: accounts.map(a => ({
                id: a._id, name: a.name, belong: a.belong, dryRun: a.dryRun,
                isTestnet: a.isTestnet, verified: a.verified, equitySource: a.equitySource,
                manualEquity: a.manualEquity,
            })),
            states: states.map(s => ({
                accountId: s.accountId, equityStart: s.equityStart, equityNow: s.equityNow,
                realizedPnl: s.realizedPnl, trades: s.trades, wins: s.wins, losses: s.losses,
                consecutiveLosses: s.consecutiveLosses, halted: s.halted, haltReason: s.haltReason,
                dailyLocked: s.dailyLocked, pausedUntil: s.pausedUntil, riskUsed: s.riskUsed,
                peakEquity: s.peakEquity,
            })),
            openTrades: openTrades.map(t => ({
                symbol: t.symbol, direction: t.direction, qty: t.qty, entryPrice: t.entryPrice,
                currentStop: t.currentStop, initialStop: t.initialStop, leverage: t.leverage,
                peakR: t.peakR, realizedR: t.realizedR, barsHeld: t.barsHeld,
                pnlUsdt: t.pnlUsdt, dryRun: t.dryRun, entryTime: t.entryTime,
            })),
            closedToday,
            lastSignals: signals.map(s => ({
                symbol: s.symbol, barTime: s.barTime, direction: s.direction, status: s.status,
                entryPrice: s.entryPrice, stopPrice: s.stopPrice, atr: s.atr,
                flowIndexes: s.flowIndexes, volumeMultiple: s.volumeMultiple,
                gateRegime: s.gateRegime, skipReason: s.skipReason,
            })),
        }, "success");
    } catch (error) {
        console.error("[SD] 状态查询失败:", error);
        return formatResponse(res, 500, 1, {}, error.message);
    }
};

export const runSDTickOnce = async (req, res) => {
    try {
        const result = await triggerSDTick();
        return formatResponse(res, 200, 0, result, "success");
    } catch (error) {
        console.error("[SD] 手动执行失败:", error);
        return formatResponse(res, 500, 1, {}, error.message);
    }
};

/** 初始化 SD 配置（幂等，给运维一键建默认配置） */
export const initSDConfig = async (req, res) => {
    try {
        const exists = await ShortTermSDConfigModel.findOne();
        if (exists) return formatResponse(res, 200, 0, {created: false}, "配置已存在");
        const cfg = await ShortTermSDConfigModel.create({enabled: false, dryRun: true});
        return formatResponse(res, 200, 0, {created: true, id: cfg._id}, "已创建默认配置（未启用）");
    } catch (error) {
        return formatResponse(res, 500, 1, {}, error.message);
    }
};
