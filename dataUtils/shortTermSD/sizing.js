/**
 * 顺势短线 SD —— 仓位与杠杆（纯函数，无 IO）
 *
 * 这是 SD 与其它策略"不通用"的核心之一：仓位、杠杆、保证金全部按账户权益现算，
 * 不读取 userTradeOptions 的 maxVolume / leverage。
 *
 * 规则（对应策略文档第七节）：
 *   1) 单笔风险 = 权益 × riskPctPerTrade（默认 1%），硬上限 riskPctHardCap（5%）
 *   2) 仓位 = 风险额 ÷（止损距离 + 双边手续费滑点）
 *      —— 注意分母是"每 1 个币价格变动对应的亏损"，所以算出来直接是数量（base）
 *   3) 杠杆 = min(maxLeverage(10), 交易所上限, 名义÷权益)
 *   4) 保证金 ≤ maxMarginPct(20%) 权益
 *   5) 总名义 ≤ maxTotalNotionalRatio(2) × 权益（组合层面，见 portfolio.js）
 *   6) 爆仓距离 ≥ liqDistanceMultiple(2) × 止损距离，不够就降杠杆；3 倍还不够就放弃
 */

export const DEFAULT_RISK = {
    riskPctPerTrade: 1,
    riskPctHardCap: 5,
    maxLeverage: 10,
    maxMarginPct: 20,
    maxTotalNotionalRatio: 2,
    liqDistanceMultiple: 2,
    minFeasibleLeverage: 3,
    feeRate: 0.0005,
    slippageRate: 0.0005,
};

const num = (v, fallback = NaN) => {
    const n = Number(v);
    return Number.isFinite(n) ? n : fallback;
};

/** 双边手续费 + 滑点率（相对价格） */
export const costRate = (risk = {}) => {
    const fee = num(risk.feeRate, DEFAULT_RISK.feeRate);
    const slip = num(risk.slippageRate, DEFAULT_RISK.slippageRate);
    return fee * 2 + slip;
};

/**
 * 计算仓位/杠杆/保证金
 * @param {Object} params
 * @param {number} params.equity          账户权益（USDT）
 * @param {number} params.entryPrice      预计入场价
 * @param {number} params.stopPrice       止损价（价格绝对值）
 * @param {string} params.direction       buy / sell
 * @param {Object} params.riskCfg         risk 配置块
 * @param {number} [params.exchangeMaxLeverage] 交易所该合约最大杠杆
 * @param {number} [params.riskPctOverride]     账户级覆盖风险%
 * @returns {Object} {feasible, reason, ...}
 */
export const computeSizing = ({
    equity,
    entryPrice,
    stopPrice,
    direction,
    riskCfg = {},
    exchangeMaxLeverage = 125,
    riskPctOverride = null,
    leverageBufferPct = 0,
}) => {
    const cfg = {...DEFAULT_RISK, ...(riskCfg || {})};
    const eq = num(equity);
    const entry = num(entryPrice);
    const stop = num(stopPrice);

    const fail = (reason, extra = {}) => ({
        feasible: false,
        reason,
        qty: 0,
        notional: 0,
        leverage: 0,
        margin: 0,
        riskUsdt: 0,
        ...extra,
    });

    if (!Number.isFinite(eq) || eq <= 0) return fail("权益无效");
    if (!Number.isFinite(entry) || entry <= 0) return fail("入场价无效");
    if (!Number.isFinite(stop) || stop <= 0) return fail("止损价无效");
    if (direction !== "buy" && direction !== "sell") return fail("方向无效");
    if (direction === "buy" && stop >= entry) return fail("多单止损价必须低于入场价");
    if (direction === "sell" && stop <= entry) return fail("空单止损价必须高于入场价");

    const stopDistance = Math.abs(entry - stop);
    const cRate = costRate(cfg);
    // 每 1 个币从入场到止损的亏损失（含手续费与滑点）
    const riskPerUnit = stopDistance + entry * cRate;

    const rawRiskPct = riskPctOverride === null || riskPctOverride === undefined
        ? num(cfg.riskPctPerTrade, DEFAULT_RISK.riskPctPerTrade)
        : num(riskPctOverride, DEFAULT_RISK.riskPctPerTrade);
    const riskPct = Math.min(Math.max(rawRiskPct, 0), num(cfg.riskPctHardCap, DEFAULT_RISK.riskPctHardCap));
    const riskUsdtPlanned = eq * riskPct / 100;

    let qty = riskUsdtPlanned / riskPerUnit;
    if (!Number.isFinite(qty) || qty <= 0) return fail("风险额不足以覆盖最小手续费滑点", {stopDistance, costRate: cRate});

    // —— 约束：总名义 ≤ ratio × 权益 ——
    const notionalCap = eq * num(cfg.maxTotalNotionalRatio, DEFAULT_RISK.maxTotalNotionalRatio);
    let notional = qty * entry;
    let adjustedByNotional = false;
    if (notional > notionalCap) {
        qty *= notionalCap / notional;
        notional = qty * entry;
        adjustedByNotional = true;
    }

    // —— 约束：爆仓距离 ≥ N × 止损距离 ——
    // 逐仓近似：爆仓距离 ≈ entry / L，要求 entry / L ≥ N × stopDist → L ≤ entry / (N × stopDist)
    const liqMultiple = num(cfg.liqDistanceMultiple, DEFAULT_RISK.liqDistanceMultiple);
    const liqCapLeverage = Math.floor(entry / (Math.max(liqMultiple, 1e-9) * stopDistance));
    const maxLeverageCfg = num(cfg.maxLeverage, DEFAULT_RISK.maxLeverage);
    const exchangeMax = num(exchangeMaxLeverage, 125);
    const allowedMaxLeverage = Math.max(0, Math.min(maxLeverageCfg, exchangeMax, liqCapLeverage));

    if (allowedMaxLeverage < num(cfg.minFeasibleLeverage, DEFAULT_RISK.minFeasibleLeverage)) {
        return fail(
            `爆仓距离不足：止损距离 ${stopDistance.toFixed(6)} 下最多只能 ${allowedMaxLeverage}x，低于 ${cfg.minFeasibleLeverage}x，放弃`,
            {stopDistance, liqCapLeverage, allowedMaxLeverage, costRate: cRate}
        );
    }

    // —— 约束：保证金 ≤ maxMarginPct × 权益 ——
    // 需要的杠杆下限 = 名义 ÷ 允许保证金；杠杆向上取整会多吃保证金，
    // 所以允许保证金按 leverageBufferPct 下调，避免实际占用顶到上限。
    const marginPct = num(cfg.maxMarginPct, DEFAULT_RISK.maxMarginPct) / 100;
    const buffer = Math.max(0, Math.min(90, num(leverageBufferPct, 0))) / 100;
    const marginBudget = eq * marginPct * (1 - buffer);
    let requiredMinLeverage = notional / marginBudget;
    let adjustedByMargin = false;
    if (requiredMinLeverage > allowedMaxLeverage) {
        // 杠杆不能再降（降杠杆只会让保证金更高）——降名义仓位，风险同步缩小
        const shrunkNotional = marginBudget * allowedMaxLeverage;
        qty *= shrunkNotional / notional;
        notional = qty * entry;
        requiredMinLeverage = notional / marginBudget;
        adjustedByMargin = true;
    }

    const leverage = Math.max(1, Math.min(Math.ceil(requiredMinLeverage), allowedMaxLeverage));
    const margin = notional / leverage;
    const riskUsdt = qty * riskPerUnit;
    const liqDistance = entry / leverage;
    const liqPrice = direction === "buy"
        ? entry * (1 - 1 / leverage)
        : entry * (1 + 1 / leverage);

    return {
        feasible: true,
        reason: "",
        equity: eq,
        entryPrice: entry,
        stopPrice: stop,
        direction,
        stopDistance,
        costRate: cRate,
        riskPerUnit,
        riskPct,
        riskUsdtPlanned,
        riskUsdt,
        qty,
        notional,
        leverage,
        margin,
        marginPctActual: margin / eq * 100,
        liqPrice,
        liqDistance,
        liqCapLeverage,
        allowedMaxLeverage,
        notionalCap,
        marginBudget,
        adjustedByNotional,
        adjustedByMargin,
    };
};

/**
 * 交易所数量精度取整（按步长向下取整，避免超出仓位）
 * @returns {{qty:number, riskUsdt:number, notional:number}}
 */
export const roundQty = (sizing, stepSize) => {
    const step = num(stepSize, 0);
    if (!sizing?.feasible || !step || step <= 0) return {qty: sizing?.qty || 0, riskUsdt: sizing?.riskUsdt || 0, notional: sizing?.notional || 0};
    // 用字符串步长避免浮点误差（如 0.001）
    const decimals = (String(step).split(".")[1] || "").length;
    const qty = Math.floor(Number(sizing.qty.toFixed(decimals + 4)) / step) * step;
    const fixed = Number(qty.toFixed(decimals));
    return {
        qty: fixed,
        riskUsdt: fixed * sizing.riskPerUnit,
        notional: fixed * sizing.entryPrice,
    };
};
