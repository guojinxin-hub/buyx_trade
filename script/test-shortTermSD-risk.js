/**
 * SD 仓位/杠杆 + 出场状态机自测（纯函数，无需数据库/交易所）
 * 运行：npx babel-node script/test-shortTermSD-risk.js
 */
import {computeSizing, costRate, roundQty} from "../dataUtils/shortTermSD/sizing";
import {stepTrade, priceToR, rToPrice} from "../dataUtils/shortTermSD/exits";

let pass = 0;
let fail = 0;
const ok = (name, cond, extra = "") => {
    if (cond) { pass++; console.log(`  ✔ ${name}${extra ? " | " + extra : ""}`); }
    else { fail++; console.error(`  ✘ ${name}${extra ? " | " + extra : ""}`); }
};
const near = (a, b, tol = 1e-6) => Number.isFinite(a) && Math.abs(a - b) <= tol;
const nearPct = (a, b, tol = 0.01) => near(a, b, tol);

const baseRisk = {riskPctPerTrade: 1, riskPctHardCap: 5, maxLeverage: 10, maxMarginPct: 20, maxTotalNotionalRatio: 2, liqDistanceMultiple: 2, minFeasibleLeverage: 3, feeRate: 0.0005, slippageRate: 0.0005};

console.log("\n[1] 手续费滑点与基础仓位");
{
    ok("双边成本率 = 0.05%×2 + 0.05% = 0.15%", near(costRate(baseRisk), 0.0015));
    // 权益 1000，入场 100，止损 98 → 风险额 10 USDT
    const s = computeSizing({equity: 1000, entryPrice: 100, stopPrice: 98, direction: "buy", riskCfg: baseRisk});
    ok("可行", s.feasible === true, s.reason);
    ok("1R 含成本 = 2 + 0.15 = 2.15", near(s.riskPerUnit, 2.15));
    ok("风险 10 USDT（1%）", near(s.riskUsdt, 10, 1e-6), `risk=${s.riskUsdt.toFixed(4)}`);
    ok("数量 = 10/2.15 ≈ 4.6512", near(s.qty, 10 / 2.15, 1e-9), `qty=${s.qty.toFixed(4)}`);
    ok("名义 ≈ 465.12", near(s.notional, s.qty * 100, 1e-6));
    ok("杠杆 = ceil(465.12/200) = 3", s.leverage === 3, `lev=${s.leverage}`);
    ok("保证金 = 名义/杠杆 ≈ 155 ≤ 200", near(s.margin, s.notional / 3) && s.margin <= 200.0001, `margin=${s.margin.toFixed(2)}`);
    ok("保证金占用 ≈15.5%", nearPct(s.marginPctActual, 15.5, 0.01), `${s.marginPctActual.toFixed(2)}%`);
    ok("爆仓距离 ≈ entry/3 = 33.3 ≫ 2×2", near(s.liqDistance, 100 / 3) && s.liqDistance >= 2 * s.stopDistance);
}

console.log("\n[2] 风险硬上限 5%");
{
    const s = computeSizing({equity: 1000, entryPrice: 100, stopPrice: 98, direction: "buy", riskCfg: baseRisk, riskPctOverride: 8});
    ok("覆盖值 8% 被硬上限压到 5%", near(s.riskPct, 5), `riskPct=${s.riskPct}`);
    ok("风险额 = 50 USDT", near(s.riskUsdtPlanned, 50));
}

console.log("\n[3] 爆仓距离不足 → 放弃");
{
    // 止损距离 40%，2 倍爆仓距离要求 → 最多 1.25x，低于 3x 下限
    const s = computeSizing({equity: 1000, entryPrice: 100, stopPrice: 60, direction: "buy", riskCfg: baseRisk});
    ok("不可行", s.feasible === false, s.reason);
    ok("原因指向爆仓距离", /爆仓距离不足/.test(s.reason));
    ok("测算上限 < 3x", s.allowedMaxLeverage < 3, `allowedMax=${s.allowedMaxLeverage}`);
}

console.log("\n[4] 名义超 2×权益 → 缩仓");
{
    // 止损极近，风险 1% 会推出 4000 名义
    const s = computeSizing({equity: 1000, entryPrice: 100, stopPrice: 99.9, direction: "buy", riskCfg: baseRisk});
    ok("触发名义缩仓", s.adjustedByNotional === true);
    ok("名义 = 2000（2×权益）", near(s.notional, 2000, 1e-6), `notional=${s.notional}`);
    ok("实际风险 < 计划风险（缩仓后风险同步变小）", s.riskUsdt < s.riskUsdtPlanned);
    ok("保证金 ≤ 200", s.margin <= 200.0001, `margin=${s.margin}`);
    ok("杠杆 ≤ 10", s.leverage <= 10, `lev=${s.leverage}`);
}

console.log("\n[5] 空单与精度取整");
{
    const s = computeSizing({equity: 1000, entryPrice: 100, stopPrice: 102, direction: "sell", riskCfg: baseRisk});
    ok("空单可行且数量相同", s.feasible && near(s.qty, 10 / 2.15, 1e-9));
    ok("空单爆仓价在入场价上方", s.liqPrice > 100, `liq=${s.liqPrice.toFixed(2)}`);
    const r = roundQty(s, 0.001);
    ok("按步长 0.001 取整后数量变小", r.qty <= s.qty && r.qty > 0, `qty=${r.qty}`);
    ok("取整后风险同步变小", r.riskUsdt <= s.riskUsdt + 1e-9);
    const r2 = roundQty(s, 1);
    ok("步长 1 取整为整数", Number.isInteger(r2.qty), `qty=${r2.qty}`);
}

console.log("\n[6] R 换算");
{
    ok("多单 1R 价格 = entry + rUnit", near(rToPrice({direction: "buy", entryPrice: 100, r: 1, rUnit: 4}), 104));
    ok("空单 1.5R 价格 = entry - 1.5×rUnit", near(rToPrice({direction: "sell", entryPrice: 100, r: 1.5, rUnit: 4}), 94));
    ok("多单价格 103 → 0.75R", near(priceToR({direction: "buy", entryPrice: 100, price: 103, rUnit: 4}), 0.75));
}

console.log("\n[7] 出场：+1R 移保本（含手续费）");
{
    const trade = {direction: "buy", entryPrice: 100, rUnit: 4, costRate: 0.0015, initialStop: 96, currentStop: 96, peakR: 0, partial1Done: false, partial2Done: false, barsHeld: 0, qty: 1, initialQty: 1, realizedR: 0};
    const {actions, state} = stepTrade({trade, bar: {o: 100, h: 104.1, l: 99.5, c: 103.5}, cfg: {}});
    const move = actions.find(a => a.type === "moveStop");
    ok("出现移动止损", !!move, actions.map(a => a.type).join(","));
    ok("止损移到 100×1.0015 = 100.15", move && near(move.price, 100.15, 1e-9), move && `stop=${move.price}`);
    ok("未触发分批", !actions.some(a => a.type === "partial"));
    ok("峰值 R = 1.025", near(state.peakR, 1.025, 1e-9));
}

console.log("\n[8] 出场：+1.5R 平 50%、台阶止损上移");
{
    const trade = {direction: "buy", entryPrice: 100, rUnit: 4, costRate: 0.0015, initialStop: 96, currentStop: 100.15, peakR: 1.025, partial1Done: false, partial2Done: false, barsHeld: 1, qty: 1, initialQty: 1, realizedR: 0};
    const {actions, state} = stepTrade({trade, bar: {o: 103.5, h: 110, l: 103, c: 109.5}, cfg: {}});
    const p1 = actions.find(a => a.type === "partial");
    ok("+1.5R 平 50%", p1 && near(p1.price, 106) && p1.qtyPctOfInitial === 50, p1 && `price=${p1.price} pct=${p1.qtyPctOfInitial}`);
    ok("剩余数量 0.5", near(state.qty, 0.5));
    ok("已落袋 0.75R", near(state.realizedR, 0.75), `realizedR=${state.realizedR}`);
    const move = actions.find(a => a.type === "moveStop");
    ok("峰值 2.5R → 台阶止损 1.5R = 106", move && near(move.price, 106), move && `stop=${move.price}`);
}

console.log("\n[9] 出场：+3R 平 30%、剩余 20% 跟 EMA20");
{
    const trade = {direction: "buy", entryPrice: 100, rUnit: 4, costRate: 0.0015, initialStop: 96, currentStop: 106, peakR: 2.5, partial1Done: true, partial2Done: false, barsHeld: 2, qty: 0.5, initialQty: 1, realizedR: 0.75};
    const {actions, state} = stepTrade({trade, bar: {o: 109.5, h: 112, l: 107, c: 111.8}, cfg: {}});
    const p2 = actions.find(a => a.type === "partial");
    ok("+3R 平 30%（初始仓位）", p2 && near(p2.price, 112) && p2.qtyPctOfInitial === 30, p2 && `pct=${p2.qtyPctOfInitial}`);
    ok("剩余 20%", near(state.qty, 0.2), `qty=${state.qty}`);
    ok("已落袋 0.75+0.9 = 1.65R", near(state.realizedR, 1.65), `realizedR=${state.realizedR}`);
    ok("台阶止损到 2R = 108", near(state.currentStop, 108), `stop=${state.currentStop}`);

    const next = stepTrade({
        trade: {...state, barsHeld: 3},
        bar: {o: 110, h: 112, l: 109, c: 109.2},
        cfg: {},
        emaNow: 109.5,
    });
    const ema = next.actions.find(a => a.type === "closeAll" && a.reason === "emaTrail");
    ok("收盘跌破 EMA20 平掉剩余", !!ema, next.actions.map(a => a.reason || a.type).join(","));
}

console.log("\n[10] 出场：同根 K 线止损与止盈都触发 → 止损先成交");
{
    const trade = {direction: "buy", entryPrice: 100, rUnit: 4, costRate: 0.0015, initialStop: 96, currentStop: 96, peakR: 0, partial1Done: false, partial2Done: false, barsHeld: 0, qty: 1, initialQty: 1, realizedR: 0};
    const {actions, state} = stepTrade({trade, bar: {o: 100, h: 130, l: 95, c: 120}, cfg: {}});
    ok("只产生止损平仓", actions.length === 1 && actions[0].type === "closeAll" && actions[0].reason === "stop", actions.map(a => a.reason).join(","));
    ok("止损价 96，亏损 1R", near(actions[0].price, 96) && near(state.realizedR, -1), `realizedR=${state.realizedR}`);
    ok("没有分批动作", !actions.some(a => a.type === "partial"));
}

console.log("\n[11] 出场：12 根不到 +1R 超时平仓");
{
    let trade = {direction: "buy", entryPrice: 100, rUnit: 4, costRate: 0.0015, initialStop: 96, currentStop: 96, peakR: 0, partial1Done: false, partial2Done: false, barsHeld: 0, qty: 1, initialQty: 1, realizedR: 0};
    let last = null;
    for (let i = 0; i < 12; i++) {
        last = stepTrade({trade: {barsHeld: i, ...trade}, bar: {o: 100, h: 101, l: 99.5, c: 100.2}, cfg: {}});
        trade = last.state;
    }
    const timeout = last.actions.find(a => a.type === "closeAll" && a.reason === "timeout");
    ok("第 12 根触发超时平仓", !!timeout, last.actions.map(a => a.reason || a.type).join(",") || "无动作");
    ok("持仓归零", near(last.state.qty, 0));
}

console.log("\n[12] 出场：2R 后回吐 0.8R 立即平");
{
    // 止损仍在 103（未被上移），本根最低 105 未触及止损，收盘 1.3R → 回吐 0.9R
    const trade = {direction: "buy", entryPrice: 100, rUnit: 4, costRate: 0.0015, initialStop: 96, currentStop: 103, peakR: 2.2, partial1Done: true, partial2Done: false, barsHeld: 5, qty: 0.5, initialQty: 1, realizedR: 0.75};
    const {actions, state} = stepTrade({trade, bar: {o: 108.8, h: 108.8, l: 105, c: 105.2}, cfg: {}});
    const gb = actions.find(a => a.type === "closeAll" && a.reason === "giveback");
    ok("触发回吐保护", !!gb, actions.map(a => a.reason).join(","));
    ok("在 105.2 平掉（不是止损价）", gb && near(gb.price, 105.2), gb && `price=${gb.price}`);
    ok("累计 R = 0.75 + 0.65 = 1.4", near(state.realizedR, 1.4, 1e-6), `realizedR=${state.realizedR}`);
}

console.log("\n[13] 空单对称性");
{
    const trade = {direction: "sell", entryPrice: 100, rUnit: 4, costRate: 0.0015, initialStop: 104, currentStop: 104, peakR: 0, partial1Done: false, partial2Done: false, barsHeld: 0, qty: 1, initialQty: 1, realizedR: 0};
    const {actions} = stepTrade({trade, bar: {o: 100, h: 100.5, l: 95, c: 96}, cfg: {}});
    const move = actions.find(a => a.type === "moveStop");
    ok("空单 1.25R → 止损下移到 99.85", move && near(move.price, 99.85, 1e-9), move && `stop=${move.price}`);

    const hit = stepTrade({trade, bar: {o: 100, h: 106, l: 90, c: 92}, cfg: {}});
    ok("空单同根止损优先", hit.actions.length === 1 && hit.actions[0].reason === "stop" && near(hit.state.realizedR, -1));
}

console.log(`\n结果：通过 ${pass}，失败 ${fail}`);
process.exit(fail ? 1 : 0);
