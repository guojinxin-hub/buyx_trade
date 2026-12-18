/**
 * 顺势短线 SD —— 交易侧配置与账户
 *
 * SD 的账户、权益、风险参数都走独立的 collection（shortTermSDAccount / shortTermSDConfig），
 * 不读 userTradeOptions，因此前端"单笔金额 / 杠杆 / 止损比例"这些设置对 SD 完全无效。
 */
import {ShortTermSDConfigModel, UserTradeOptionsModel} from "buydip_scheme";
import moment from "moment";

export const SD_STRATEGY = "shortTermSD";

export const DEFAULT_SD_CONFIG = {
    enabled: false,
    gate: {
        symbols: ["BTC", "ETH"],
        maPeriod: 50,
        changeDays: 7,
        changePct: 3,
        changeMode: "close",
        downDays: 7,
    },
    coin: {symbols: ["BTC", "ETH", "SOL"], maPeriod: 20},
    entry: {
        interval: "30m",
        flowThreshold: 1.0,     // 信号K 资金流指数 > 阈值
        flowBasePeriod: 20,     // 资金流指数基数：近 20 根 30M 资金流总量均值
        flowSource: "auto",
        flowUrlTemplate: "",
        flowExchangeList: "BINANCE",
        volumeMultiplier: 2,    // 信号K 成交量 > 前一根 × N
        volumeField: "v",
        maPeriod: 200,          // 信号K 最高价 vs 30M MA200：< MA 做多，> MA 做空
        atrPeriod: 14,
        barsLimit: 200,
        maxSignalAgeBars: 1,
        maxEntryDriftPct: 0.5,
    },
    risk: {
        riskPctPerTrade: 1,
        riskPctHardCap: 5,
        maxLeverage: 10,
        maxMarginPct: 20,
        maxTotalNotionalRatio: 2,
        liqDistanceMultiple: 2,
        minFeasibleLeverage: 3,
        feeRate: 0.0005,
        slippageRate: 0.0005,
    },
    exit: {
        stopAtrMultiple: 0.3,
        maxStopAtrMultiple: 1.5,
        breakevenAtR: 1,
        partial1AtR: 1.5,
        partial1Pct: 50,
        partial2AtR: 3,
        partial2Pct: 30,
        trailRestPct: 20,
        trailEmaPeriod: 20,
        timeoutBars: 12,   // 12 根 30M = 6 小时
        timeoutRequireR: 1,
        stepTrailEveryR: 0.5,
        givebackAfterR: 2,
        givebackR: 0.8,
        dailyProfitLockPct: 5,
    },
    portfolio: {
        onePositionPerSymbol: true,
        maxPortfolioRiskPct: 10,
        dailyLossStopPct: 1.5,
        maxConsecutiveLosses: 3,
        consecutiveLossPauseHours: 24,
        maxDrawdownPct: 10,
        dayAnchor: "UTC",
    },
    live: {
        interval: "30m",
        execDelaySec: 20,
        leverageBufferPct: 20,
        maxOpenPositionsPerAccount: 3,
    },
};


export const mergeSDConfig = (doc) => {
    const src = doc && typeof doc === "object" ? doc : {};
    const out = {...DEFAULT_SD_CONFIG};
    Object.keys(DEFAULT_SD_CONFIG).forEach(key => {
        const base = DEFAULT_SD_CONFIG[key];
        const val = src[key];
        if (base && typeof base === "object" && !Array.isArray(base)) {
            out[key] = {...base, ...(val && typeof val === "object" ? val : {})};
        } else if (val !== undefined && val !== null) {
            out[key] = val;
        }
    });
    return out;
};

export const loadSDConfig = async () => {
    try {
        const doc = await ShortTermSDConfigModel.findOne().sort({updatedAt: -1}).lean();
        return mergeSDConfig(doc);
    } catch (error) {
        console.error("[SD] 读取配置失败，使用默认配置:", error.message);
        return mergeSDConfig(null);
    }
};

/**
 * 激活的 SD 账户
 *
 * SD 与其它策略共用同一份用户交易配置（userTradeOptions），不再有独立账户表。
 * 只取账户身份相关字段（userId / apiKey / belong / isActive），
 * 仓位、杠杆、止损全部由 SD 自己算，不读 maxVolume / leverage / stopLoss。
 */
export const loadSDAccounts = async () => {
    try {
        const rows = await UserTradeOptionsModel.find({
            isActive: true,
            isDelete: {$ne: true},
        }).sort({createdAt: 1}).lean();

        return rows.map(row => ({
            _id: row._id,
            userId: row.userId,
            name: row.userId ? `用户 ${String(row.userId).slice(-6)}` : String(row._id),
            belong: row.belong,
            apiKey: row.apiKey,
            apiSecret: row.apiSecret,
            passphrase: row.passphrase,
            isTestnet: !!row.isTestOption,
            isActive: true,
            // 原始记录：apiTrade 下单需要完整 userOptions（含 currency / isTestOption 等）
            raw: row,
        }));
    } catch (error) {
        console.error("[SD] 读取账户失败:", error.message);
        return [];
    }
};

/** SD 当日键（默认 UTC，可配置为北京时间） */
export const sdDayKey = (ts = Date.now(), anchor = "UTC") => {
    const m = anchor === "Asia/Shanghai" ? moment(ts).utcOffset(8) : moment(ts).utc();
    return m.format("YYYY-MM-DD");
};

/** 该日 0 点时间戳 */
export const sdDayStart = (ts = Date.now(), anchor = "UTC") => {
    if (anchor === "Asia/Shanghai") return moment(ts).utcOffset(8).startOf("day").valueOf();
    return moment.utc(ts).startOf("day").valueOf();
};
