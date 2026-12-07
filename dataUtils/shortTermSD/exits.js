/**
 * 顺势短线 SD —— 出场状态机（纯函数，无 IO）
 *
 * 每根 30M K 线收盘后调用一次，输入"当前持仓状态 + 这根 K 线"，输出"要执行的动作"。
 * 之所以按 K 线而不是逐秒判断：
 *   - 策略文档第 7 条明确"同根 K 线止损与止盈都触发，按止损先成交"，这是 K 线级语义；
 *   - 12 根 K 线超时、+1.5R/+3R 分批、台阶止损，也都以收盘 K 线为准；
 *   - 真正的硬止损由交易所条件单兜底（下单时就挂好），不会因为按 K 线判断而漏掉。
 *
 * 判定顺序：硬止损 → 超时 → 回吐保护 → +1.5R 平 50% → +3R 平 30% → 剩余跟 EMA20 → 移动止损
 */
import {costRate} from "./sizing";

export const DEFAULT_EXIT = {
    stopAtrMultiple: 0.3,
    maxStopAtrMultiple: 1.5,
    breakevenAtR: 1,
    partial1AtR: 1.5,
    partial1Pct: 50,
    partial2AtR: 3,
    partial2Pct: 30,
    trailRestPct: 20,
    trailEmaPeriod: 20,
    timeoutBars: 12,
    timeoutRequireR: 1,
    stepTrailEveryR: 0.5,
    givebackAfterR: 2,
    givebackR: 0.8,
};

const num = (v, f = NaN) => {
    const n = Number(v);
    return Number.isFinite(n) ? n : f;
};

/** 由价格算浮动 R */
export const priceToR = ({direction, entryPrice, price, rUnit}) => {
    const d = direction === "buy" ? price - entryPrice : entryPrice - price;
    return d / rUnit;
};

/** 由 R 算价格 */
export const rToPrice = ({direction, entryPrice, r, rUnit}) => (
    direction === "buy" ? entryPrice + r * rUnit : entryPrice - r * rUnit
);

/** 止盈/止损价按 tick 对齐（多单向下保护利润，空单向上） */
export const alignStopPrice = ({direction, price, tick}) => {
    const t = num(tick, 0);
    if (!t || t <= 0) return price;
    if (direction === "buy") return Math.floor(price / t) * t;
    return Math.ceil(price / t) * t;
};

/**
 * 推进一根 K 线
 *
 * @param {Object} params
 * @param {Object} params.trade 持仓状态（见下）
 * @param {Object} params.bar   这根已收盘 K 线 {o,h,l,c}
 * @param {Object} params.cfg   exit 配置块
 * @param {number} [params.emaNow] 当前 30M EMA20（用于剩余 20% 跟踪）
 * @param {number} [params.tickSize] 价格精度（移动止损时对齐，可选）
 * @returns {{actions:Array, state:Object}}
 *
 * trade 需要字段：direction, entryPrice, rUnit, costRate, initialStop, currentStop,
 *                peakR, partial1Done, partial2Done, barsHeld, qty, initialQty, realizedR
 */
export const stepTrade = ({trade, bar, cfg = {}, emaNow = null, tickSize = null}) => {
    const e = {...DEFAULT_EXIT, ...(cfg || {})};
    const dir = trade.direction;
    const entry = num(trade.entryPrice);
    const rUnit = num(trade.rUnit);
    const cRate = num(trade.costRate, costRate({}));
    const initialQty = num(trade.initialQty, num(trade.qty, 0));

    const state = {
        ...trade,
        currentStop: num(trade.currentStop, num(trade.initialStop)),
        peakR: num(trade.peakR, 0),
        realizedR: num(trade.realizedR, 0),
        barsHeld: num(trade.barsHeld, 0) + 1,
        qty: num(trade.qty, initialQty),
    };
    const actions = [];
    const remainingPct = initialQty > 0 ? state.qty / initialQty * 100 : 0;

    if (!Number.isFinite(entry) || !Number.isFinite(rUnit) || rUnit <= 0) {
        return {actions: [{type: "error", reason: "持仓 R 单位无效"}], state};
    }
    if (!bar || !Number.isFinite(num(bar.h)) || !Number.isFinite(num(bar.l)) || !Number.isFinite(num(bar.c))) {
        return {actions, state};
    }

    // 0) 本根 K 线的浮动 R 与最优点
    const closeR = priceToR({direction: dir, entryPrice: entry, price: num(bar.c), rUnit});
    const extremeR = dir === "buy"
        ? priceToR({direction: dir, entryPrice: entry, price: num(bar.h), rUnit})
        : priceToR({direction: dir, entryPrice: entry, price: num(bar.l), rUnit});
    state.peakR = Math.max(state.peakR, extremeR, closeR);

    // 1) 硬止损/移动止损（同根同时触及止损与止盈 → 止损先成交）
    const stopHit = dir === "buy" ? num(bar.l) <= state.currentStop : num(bar.h) >= state.currentStop;
    if (stopHit) {
        const stopR = priceToR({direction: dir, entryPrice: entry, price: state.currentStop, rUnit});
        const isTrail = state.currentStop !== num(trade.initialStop, state.currentStop);
        actions.push({
            type: "closeAll",
            price: state.currentStop,
            r: stopR,
            reason: isTrail ? "trailStop" : "stop",
            qtyPctOfInitial: remainingPct,
        });
        state.qty = 0;
        state.realizedR += (remainingPct / 100) * stopR;
        return {actions, state};
    }

    // 2) 12 根（30M × 12 = 6 小时）不到 +1R → 平
    if (state.barsHeld >= num(e.timeoutBars) && state.peakR < num(e.timeoutRequireR)) {
        actions.push({
            type: "closeAll",
            price: num(bar.c),
            r: closeR,
            reason: "timeout",
            qtyPctOfInitial: remainingPct,
        });
        state.qty = 0;
        state.realizedR += (remainingPct / 100) * closeR;
        return {actions, state};
    }

    // 3) 回吐保护：浮盈到过 2R 后回吐超 0.8R 立即平
    if (state.peakR >= num(e.givebackAfterR) && (state.peakR - closeR) >= num(e.givebackR)) {
        actions.push({
            type: "closeAll",
            price: num(bar.c),
            r: closeR,
            reason: "giveback",
            qtyPctOfInitial: remainingPct,
        });
        state.qty = 0;
        state.realizedR += (remainingPct / 100) * closeR;
        return {actions, state};
    }

    // 4) +1.5R 平 50%（按初始仓位的比例）
    if (!state.partial1Done && state.peakR >= num(e.partial1AtR)) {
        const price = num(rToPrice({direction: dir, entryPrice: entry, r: num(e.partial1AtR), rUnit}));
        actions.push({
            type: "partial",
            price,
            r: num(e.partial1AtR),
            reason: "partial1R",
            qtyPctOfInitial: Math.min(num(e.partial1Pct), remainingPct),
        });
        state.partial1Done = true;
        state.realizedR += (num(e.partial1Pct) / 100) * num(e.partial1AtR);
        state.qty = Math.max(0, state.qty - initialQty * num(e.partial1Pct) / 100);
    }

    // 5) +3R 平 30%
    if (!state.partial2Done && state.peakR >= num(e.partial2AtR)) {
        const price = num(rToPrice({direction: dir, entryPrice: entry, r: num(e.partial2AtR), rUnit}));
        const pctNow = initialQty > 0 ? state.qty / initialQty * 100 : 0;
        const pct = Math.min(num(e.partial2Pct), pctNow);
        if (pct > 0) {
            actions.push({
                type: "partial",
                price,
                r: num(e.partial2AtR),
                reason: "partial3R",
                qtyPctOfInitial: pct,
            });
            state.realizedR += (pct / 100) * num(e.partial2AtR);
            state.qty = Math.max(0, state.qty - initialQty * pct / 100);
        }
        state.partial2Done = true;
    }

    // 6) 剩余 20% 跟 EMA20（收盘跌破/升破即平）
    const restPct = initialQty > 0 ? state.qty / initialQty * 100 : 0;
    if (state.partial2Done && restPct > 0 && Number.isFinite(num(emaNow)) && num(emaNow) > 0) {
        const crossDown = dir === "buy" && num(bar.c) < num(emaNow);
        const crossUp = dir === "sell" && num(bar.c) > num(emaNow);
        if (crossDown || crossUp) {
            actions.push({
                type: "closeAll",
                price: num(bar.c),
                r: closeR,
                reason: "emaTrail",
                qtyPctOfInitial: restPct,
            });
            state.qty = 0;
            state.realizedR += (restPct / 100) * closeR;
            return {actions, state};
        }
    }

    // 7) 移动止损：+1R 移保本（含手续费）→ 台阶每 0.5R 上移 0.5R
    const breakevenR = num(e.breakevenAtR);
    if (state.peakR >= breakevenR) {
        const breakevenStop = dir === "buy"
            ? entry * (1 + cRate)
            : entry * (1 - cRate);
        let targetStop = breakevenStop;

        const stepEvery = num(e.stepTrailEveryR);
        if (stepEvery > 0 && state.peakR >= breakevenR + stepEvery) {
            const steps = Math.floor((state.peakR - breakevenR) / stepEvery);
            const stepR = steps * stepEvery;
            const stepStop = rToPrice({direction: dir, entryPrice: entry, r: stepR, rUnit});
            targetStop = dir === "buy" ? Math.max(targetStop, stepStop) : Math.min(targetStop, stepStop);
        }

        const aligned = tickSize ? alignStopPrice({direction: dir, price: targetStop, tick: tickSize}) : targetStop;
        const better = dir === "buy"
            ? aligned > state.currentStop * (1 + 1e-9)
            : aligned < state.currentStop * (1 - 1e-9);
        if (better) {
            state.currentStop = aligned;
            state.breakevenSet = true;
            actions.push({
                type: "moveStop",
                price: aligned,
                stopR: priceToR({direction: dir, entryPrice: entry, price: aligned, rUnit}),
                reason: "trail",
            });
        }
    }

    return {actions, state};
};

/**
 * 反手/异常收敛：判断持仓是否已不存在（交易所被手工平掉等）
 * @returns {boolean}
 */
export const isFlat = (trade) => !trade || num(trade.qty, 0) <= 0;
