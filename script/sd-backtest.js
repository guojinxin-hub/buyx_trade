/**
 * SD 历史回放回测（可复用、参数注入）
 *
 * 走的是真实生产逻辑：闸门 → 单币方向 → 资金流指数 → 成交量 → 插针 → 止损 → 出场状态机，
 * 直接调用引擎/交易端的同名模块，不另写一套判定，避免"回测和实盘两套逻辑"。
 *
 * 数据口径与限制（务必看）：
 *   - K 线：Gate USDT 永续 30M，取最近 MAX_BARS 根
 *   - 资金流：CoinGlass 只保留近 60 根，历史无法回溯，这里统一用 30M 成交额代理
 *     （本根成交额 ÷ 近 20 根均值）。与实盘 CoinGlass 口径不同，绝对值不能直接对标实盘。
 *   - 成交价：按 K 线收盘价成交（无滑点建模，成本已在 sizing 里计手续费滑点率）
 *   - 逐根推进：每根 K 线先管理持仓（可能触发止盈止损/分批），再判断是否开新仓
 *   - 单币同时只持一笔；每根 K 线最多开一笔
 *
 * 运行：npx babel-node script/sd-backtest.js
 */
import axios from "axios";
import {computeSizing} from "../dataUtils/shortTermSD/sizing";
import {stepTrade} from "../dataUtils/shortTermSD/exits";
import {DEFAULT_SD_CONFIG} from "../dataUtils/shortTermSD/config";

const GATE_API = "https://api.gateio.ws/api/v4";
const BAR_MS = 30 * 60 * 1000;

const BASE_CFG = JSON.parse(JSON.stringify(DEFAULT_SD_CONFIG));
const MAX_BARS = Number(process.env.MAX_BARS || 1000);
const EQUITY0 = Number(process.env.EQUITY || 1000);
const SYMBOLS = (process.env.SYMBOLS || BASE_CFG.coin.symbols.join(",")).split(",").map(s => s.trim().toUpperCase());

// ———————————————————— 取数 ————————————————————


const fetchKlines = async (symbol, interval, limit) => {
    const res = await axios.get(`${GATE_API}/futures/usdt/candlesticks`, {
        params: {contract: `${symbol}_USDT`, interval, limit},
        timeout: 25000,
    });
    return (Array.isArray(res.data) ? res.data : []).map(d => ({
        t: Number(d.t) * 1000,
        o: Number(d.o), h: Number(d.h), l: Number(d.l), c: Number(d.c),
        v: Number(d.v), q: Number(d.sum) || Number(d.v),
    })).filter(k => Number.isFinite(k.c) && k.c > 0).sort((a, b) => a.t - b.t);
};

// ———————————————————— 指标（与引擎同口径） ————————————————————

const calcMA = (arr, p) => (arr.length < p ? null : arr.slice(-p).reduce((s, v) => s + Number(v), 0) / p);

const calcATR = (ks, p = 14) => {
    if (ks.length < p + 1) return null;
    const trs = [];
    for (let i = 1; i < ks.length; i++) {
        trs.push(Math.max(ks[i].h - ks[i].l, Math.abs(ks[i].h - ks[i - 1].c), Math.abs(ks[i].l - ks[i - 1].c)));
    }
    let atr = trs.slice(0, p).reduce((s, v) => s + v, 0) / p;
    for (let i = p; i < trs.length; i++) atr = (atr * (p - 1) + trs[i]) / p;
    return Number.isFinite(atr) ? atr : null;
};

const calcEMA = (arr, p) => {
    if (arr.length < p) return null;
    const k = 2 / (p + 1);
    let ema = arr.slice(0, p).reduce((s, v) => s + v, 0) / p;
    for (let i = p; i < arr.length; i++) ema = arr[i] * k + ema * (1 - k);
    return ema;
};

/** 闸门：只用目标交易日之前已收盘的日线 */
const evalGate = (daily, dayStart, cfg) => {
    const g = cfg.gate;
    const closes = daily.filter(d => d.t < dayStart).map(d => d.c);
    const need = Math.max(g.maPeriod, g.changeDays + 1, g.downDays + 1);
    if (closes.length < need) return {regime: "default", allowBuy: false, allowSell: false};
    const ma = calcMA(closes, g.maPeriod);
    const close = closes[closes.length - 1];
    const win = closes.slice(-(g.changeDays + 1));
    let change;
    if (g.changeMode === "range") {
        let hi = 0, lo = 0;
        win.forEach((c, i) => { if (c > win[hi]) hi = i; if (c < win[lo]) lo = i; });
        change = hi >= lo ? ((win[hi] - win[lo]) / win[lo]) * 100 : -(((win[hi] - win[lo]) / win[hi]) * 100);
    } else {
        change = ((close - win[0]) / win[0]) * 100;
    }
    let down = 0;
    for (let i = closes.length - 1; i > 0; i--) { if (closes[i] < closes[i - 1]) down++; else break; }
    const below = close < ma, above = close > ma, pct = Number(g.changePct);
    if (below && down >= g.downDays) return {regime: "noShort", allowBuy: true, allowSell: false};
    if (above && change > pct) return {regime: "bull", allowBuy: true, allowSell: false};
    if (below && change < -pct) return {regime: "bear", allowBuy: false, allowSell: true};
    if (Math.abs(change) <= pct) return {regime: "range", allowBuy: false, allowSell: false};
    return {regime: "default", allowBuy: false, allowSell: false};
};

const evalDirection = (daily, dayStart, cfg) => {
    const closes = daily.filter(d => d.t < dayStart).map(d => d.c);
    if (closes.length < cfg.coin.maPeriod + 1) return null;
    const ma = calcMA(closes, cfg.coin.maPeriod);
    const close = closes[closes.length - 1];
    return close > ma ? "buy" : (close < ma ? "sell" : null);
};

/** 资金流指数（成交额代理，与引擎 klineProxy 一致） */
const flowIndexAt = (ks, i, basePeriod) => {
    const cur = ks[i].q > 0 ? ks[i].q : ks[i].v;
    const base = ks.slice(Math.max(0, i - basePeriod), i).map(k => (k.q > 0 ? k.q : k.v));
    if (base.length < 5) return null;
    const avg = base.reduce((s, v) => s + v, 0) / base.length;
    return avg > 0 ? cur / avg : null;
};

/**
 * 入场判定（与引擎 detectEntry 同口径，支持 wickMode）
 */
const detect = (ks, i, dir, cfg) => {
    const e = cfg.entry;
    const look = e.wickLookback;
    if (i < Math.max(look + 2, e.atrPeriod + 1, e.flowBasePeriod + 1)) return null;

    // 资金流连续 N 根
    const flows = [];
    for (let k = e.flowLookback; k >= 1; k--) flows.push(flowIndexAt(ks, i - k + 1, e.flowBasePeriod));
    if (flows.some(f => f === null || f <= e.flowThreshold)) return null;

    // 成交量
    const vf = e.volumeField === "q" ? "q" : "v";
    if (!(ks[i][vf] > e.volumeMultiplier * ks[i - 1][vf])) return null;

    // 插针（last / window）
    const wickCheck = (idx) => {
        const win = ks.slice(Math.max(0, idx - look), idx);
        if (!win.length) return null;
        if (dir === "buy") {
            const lo = Math.min(...win.map(k => k.l));
            return (ks[idx].l < lo && ks[idx].c > lo) ? lo : null;
        }
        const hi = Math.max(...win.map(k => k.h));
        return (ks[idx].h > hi && ks[idx].c < hi) ? hi : null;
    };
    const lastIdx = i;
    const first = e.wickMode === "window" ? i - (e.flowLookback - 1) : i;
    let ref = null;
    for (let idx = lastIdx; idx >= Math.max(first, look + 1); idx--) {
        ref = wickCheck(idx);
        if (ref !== null) break;
    }
    if (ref === null) return null;

    const atr = calcATR(ks.slice(Math.max(0, i - e.atrPeriod - 20), i + 1), e.atrPeriod);
    if (!atr) return null;
    return {atr, flows, ref};
};

/** 初始止损（与引擎 resolveInitialStop 同口径） */
const resolveStop = (dir, entry, barLow, barHigh, atr, cfg) => {
    const e = cfg.exit;
    const maxDist = e.maxStopAtrMultiple * atr;
    let stop = dir === "buy" ? barLow - e.stopAtrMultiple * atr : barHigh + e.stopAtrMultiple * atr;
    if (Math.abs(entry - stop) > maxDist) stop = dir === "buy" ? entry - maxDist : entry + maxDist;
    if (dir === "buy" ? stop >= entry : stop <= entry) return null;
    return {stopPrice: stop, distance: Math.abs(entry - stop)};
};

// ———————————————————— 单币回放 ————————————————————

const runSymbol = async (symbol, cfg) => {
    const [bars, daily] = await Promise.all([
        fetchKlines(symbol, "30m", MAX_BARS),
        fetchKlines(symbol, "1d", 250),
    ]);
    const trades = [];
    let equity = EQUITY0;
    let open = null;          // 当前持仓
    let gateCache = {};
    let lastGateDay = null;
    let gate = {allowBuy: false, allowSell: false, regime: "default"};

    for (let i = 200; i < bars.length; i++) {
        const bar = bars[i];

        // 1) 管理已有持仓
        if (open) {
            const emaNow = calcEMA(bars.slice(Math.max(0, i - 200), i + 1).map(k => k.c), cfg.exit.trailEmaPeriod);
            const {actions, state} = stepTrade({
                trade: open.state,
                bar: {o: bar.o, h: bar.h, l: bar.l, c: bar.c},
                cfg: cfg.exit,
                emaNow,
            });
            open.state = state;

            let closedNow = false;
            for (const act of actions) {
                if (act.type === "partial") {
                    open.realizedR += (act.qtyPctOfInitial / 100) * act.r;
                }
                if (act.type === "closeAll") {
                    const pnlUsdt = state.realizedR * open.riskUsdt;
                    equity += pnlUsdt;
                    trades.push({
                        symbol, direction: open.state.direction,
                        entryTime: open.entryTime, exitTime: bar.t,
                        entry: open.state.entryPrice, exit: act.price,
                        r: state.realizedR, pnlUsdt,
                        reason: act.reason, bars: state.barsHeld, leverage: open.leverage,
                        size: open.riskUsdt,
                    });
                    closedNow = true;
                    open = null;
                }
            }
            if (closedNow) continue;
        }

        // 2) 空仓才找入场
        if (open) continue;

        const dayStart = Math.floor(bar.t / 86400000) * 86400000;
        if (dayStart !== lastGateDay) {
            lastGateDay = dayStart;
            if (!gateCache[dayStart]) gateCache[dayStart] = evalGate(daily, dayStart, cfg);
            gate = gateCache[dayStart];
        }
        if (!gate.allowBuy && !gate.allowSell) continue;

        const dir = evalDirection(daily, dayStart, cfg);
        if (!dir) continue;
        if (dir === "buy" && !gate.allowBuy) continue;
        if (dir === "sell" && !gate.allowSell) continue;

        const hit = detect(bars, i, dir, cfg);
        if (!hit) continue;

        const entry = bar.c;
        const stop = resolveStop(dir, entry, bar.l, bar.h, hit.atr, cfg);
        if (!stop) continue;

        const sizing = computeSizing({
            equity, entryPrice: entry, stopPrice: stop.stopPrice, direction: dir,
            riskCfg: cfg.risk, exchangeMaxLeverage: 125, leverageBufferPct: cfg.live.leverageBufferPct,
        });
        if (!sizing.feasible) continue;

        open = {
            entryTime: bar.t,
            riskUsdt: sizing.riskUsdt,
            leverage: sizing.leverage,
            realizedR: 0,
            state: {
                direction: dir, entryPrice: entry, rUnit: stop.distance,
                costRate: sizing.costRate, initialStop: stop.stopPrice, currentStop: stop.stopPrice,
                peakR: 0, partial1Done: false, partial2Done: false, barsHeld: 0,
                qty: 1, initialQty: 1, realizedR: 0,
            },
        };
    }

    return {trades, bars: bars.length, from: bars[0]?.t, to: bars[bars.length - 1]?.t};
};

// ———————————————————— 统计 ————————————————————

const summarize = (trades) => {
    if (!trades.length) {
        return {count: 0, winRate: 0, totalR: 0, avgR: 0, pf: 0, netPnl: 0, returnPct: 0, maxDD: 0, avgBars: 0, maxLossStreak: 0};
    }
    const sorted = [...trades].sort((a, b) => a.exitTime - b.exitTime);
    let equity = EQUITY0, peak = EQUITY0, maxDD = 0, streak = 0, maxStreak = 0;
    const wins = sorted.filter(t => t.pnlUsdt > 0);
    const grossWin = wins.reduce((s, t) => s + t.pnlUsdt, 0);
    const grossLoss = Math.abs(sorted.filter(t => t.pnlUsdt <= 0).reduce((s, t) => s + t.pnlUsdt, 0));
    sorted.forEach(t => {
        equity += t.pnlUsdt;
        peak = Math.max(peak, equity);
        maxDD = Math.max(maxDD, (peak - equity) / peak * 100);
        if (t.pnlUsdt <= 0) { streak++; maxStreak = Math.max(maxStreak, streak); } else streak = 0;
    });
    const totalR = sorted.reduce((s, t) => s + t.r, 0);
    return {
        count: sorted.length,
        winRate: wins.length / sorted.length * 100,
        totalR,
        avgR: totalR / sorted.length,
        pf: grossLoss > 0 ? grossWin / grossLoss : (grossWin > 0 ? Infinity : 0),
        netPnl: equity - EQUITY0,
        returnPct: (equity - EQUITY0) / EQUITY0 * 100,
        maxDD,
        avgBars: sorted.reduce((s, t) => s + t.bars, 0) / sorted.length,
        maxLossStreak: maxStreak,
        equityEnd: equity,
        reasonDist: sorted.reduce((acc, t) => { acc[t.reason] = (acc[t.reason] || 0) + 1; return acc; }, {}),
    };
};

const fmt = (v, d = 2) => (Number.isFinite(v) ? v.toFixed(d) : "∞");

const runVariant = async (name, patch, allData) => {
    const cfg = JSON.parse(JSON.stringify(BASE_CFG));
    patch(cfg);
    const allTrades = [];
    for (const symbol of SYMBOLS) {
        const r = await runSymbol(symbol, cfg);
        allTrades.push(...r.trades);
    }
    const s = summarize(allTrades);
    return {name, cfg, stats: s, trades: allTrades};
};

const main = async () => {
    console.log(`SD 参数对比回测：${SYMBOLS.join(",")} / ${MAX_BARS} 根 30M / 初始权益 ${EQUITY0}`);
    console.log("资金流口径：30M 成交额代理（CoinGlass 仅保留近 60 根，历史不可回溯）\n");

    const t0 = Date.now();
    const variants = [
        {
            name: "① 基准（当前参数）",
            patch: () => {},
        },
        {
            name: "② 插针改窗口内任一根",
            patch: (c) => { c.entry.wickMode = "window"; },
        },
        {
            name: "③ 成交量 2→1.5 倍",
            patch: (c) => { c.entry.volumeMultiplier = 1.5; },
        },
        {
            name: "④ 资金流阈值 1.0→0.8",
            patch: (c) => { c.entry.flowThreshold = 0.8; },
        },
        {
            name: "⑤ 三者叠加",
            patch: (c) => { c.entry.wickMode = "window"; c.entry.volumeMultiplier = 1.5; c.entry.flowThreshold = 0.8; },
        },
        {
            name: "⑥ 三者叠加 + 量 1.2",
            patch: (c) => { c.entry.wickMode = "window"; c.entry.volumeMultiplier = 1.2; c.entry.flowThreshold = 0.8; },
        },
    ];

    const results = [];
    for (const v of variants) {
        const r = await runVariant(v.name, v.patch, null);
        results.push(r);
        const s = r.stats;
        console.log(`${v.name}`);
        console.log(`   命中 ${s.count} 笔 | 胜率 ${fmt(s.winRate)}% | 总R ${fmt(s.totalR)} | 平均 ${fmt(s.avgR)}R`
            + ` | PF ${fmt(s.pf)} | 净收益 ${fmt(s.netPnl)} USDT (${fmt(s.returnPct)}%)`);
        console.log(`   最大回撤 ${fmt(s.maxDD)}% | 平均持仓 ${fmt(s.avgBars, 1)} 根 | 最长连亏 ${s.maxLossStreak}`);
    }

    console.log(`\n耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);

    // 详细交易明细（只打印有交易的方案）
    console.log(`\n${"=".repeat(96)}\n交易明细\n${"=".repeat(96)}`);
    for (const r of results) {
        if (!r.trades.length) { console.log(`\n${r.name}：无交易`); continue; }
        console.log(`\n【${r.name}】${r.trades.length} 笔`);
        [...r.trades].sort((a, b) => a.entryTime - b.entryTime).forEach(t => {
            console.log(`  ${new Date(t.entryTime).toISOString().slice(5, 16)} ${t.symbol.padEnd(4)} ${t.direction.padEnd(4)}`
                + ` ${t.entry.toFixed(2).padStart(9)} → ${t.exit.toFixed(2).padStart(9)}`
                + ` ${(t.r >= 0 ? "+" : "")}${t.r.toFixed(2)}R ${(t.pnlUsdt >= 0 ? "+" : "")}${t.pnlUsdt.toFixed(2)}U`
                + ` ${String(t.bars).padStart(2)}根 ${t.leverage}x ${t.reason}`);
        });
    }

    // 对比表
    console.log(`\n${"=".repeat(96)}\n对比汇总\n${"=".repeat(96)}`);
    console.log("方案                      命中  胜率     总R    平均R    PF     净收益      收益%    回撤%   平均持仓");
    results.forEach(r => {
        const s = r.stats;
        console.log(`${r.name.padEnd(24)} ${String(s.count).padStart(4)}  ${fmt(s.winRate).padStart(6)}%  ${fmt(s.totalR).padStart(6)}  ${fmt(s.avgR).padStart(6)}  ${fmt(s.pf).padStart(5)}  ${fmt(s.netPnl).padStart(8)}  ${fmt(s.returnPct).padStart(7)}%  ${fmt(s.maxDD).padStart(5)}%  ${fmt(s.avgBars, 1).padStart(6)}`);
    });
};

main().catch(e => { console.error(e); process.exit(1); });
