/**
 * 顺势短线 SD —— 本地仿真（无需数据库/交易所密钥）
 *
 * 用途：验证策略机制本身（闸门→方向→入场→仓位→出场）在真实行情上的行为，
 * 不是正式回测（资金流用 30M 成交额代理、按 K 线收盘成交、未计资金费率）。
 *
 * 运行：npx babel-node script/sim-shortTermSD.js
 * 可选：SYMBOLS=BTC,ETH,SOL BARS=800 EQUITY=1000
 */
import axios from "axios";
import {computeSizing} from "../dataUtils/shortTermSD/sizing";
import {stepTrade, priceToR} from "../dataUtils/shortTermSD/exits";
import {DEFAULT_SD_CONFIG} from "../dataUtils/shortTermSD/config";

const GATE = "https://api.gateio.ws/api/v4";
const BAR_MS = 30 * 60 * 1000;
const cfg = DEFAULT_SD_CONFIG;

const SYMBOLS = (process.env.SYMBOLS || "BTC,ETH,SOL").split(",").map(s => s.trim().toUpperCase());
const BARS = Number(process.env.BARS || 1000);
const EQUITY0 = Number(process.env.EQUITY || 1000);

const fetchKlines = async (symbol, interval, limit) => {
    const res = await axios.get(`${GATE}/futures/usdt/candlesticks`, {
        params: {contract: `${symbol}_USDT`, interval, limit},
        timeout: 20000,
    });
    return (Array.isArray(res.data) ? res.data : []).map(d => ({
        t: Number(d.t) * 1000,
        o: Number(d.o), h: Number(d.h), l: Number(d.l), c: Number(d.c),
        v: Number(d.v), q: Number(d.sum) || Number(d.v),
    })).filter(k => Number.isFinite(k.c) && k.c > 0).sort((a, b) => a.t - b.t);
};

const calcMA = (arr, p) => (arr.length < p ? null : arr.slice(-p).reduce((s, v) => s + v, 0) / p);

const calcATR = (ks, p = 14) => {
    if (ks.length < p + 1) return null;
    const trs = [];
    for (let i = 1; i < ks.length; i++) {
        trs.push(Math.max(ks[i].h - ks[i].l, Math.abs(ks[i].h - ks[i - 1].c), Math.abs(ks[i].l - ks[i - 1].c)));
    }
    let atr = trs.slice(0, p).reduce((s, v) => s + v, 0) / p;
    for (let i = p; i < trs.length; i++) atr = (atr * (p - 1) + trs[i]) / p;
    return atr;
};

/** 闸门：用 bar 所在 UTC 交易日之前已收盘的日线 */
const evalGate = (daily, dayStart) => {
    const closes = daily.filter(d => d.t < dayStart).map(d => d.c);
    const need = Math.max(cfg.gate.maPeriod, cfg.gate.changeDays + 1, cfg.gate.downDays + 1);
    if (closes.length < need) return {regime: "default", allowBuy: false, allowSell: false};
    const ma = calcMA(closes, cfg.gate.maPeriod);
    const close = closes[closes.length - 1];
    const prev = closes[closes.length - 1 - cfg.gate.changeDays];
    const change = prev ? (close - prev) / prev * 100 : null;
    let down = 0;
    for (let i = closes.length - 1; i > 0; i--) {
        if (closes[i] < closes[i - 1]) down++;
        else break;
    }
    const below = close < ma;
    const above = close > ma;
    const pct = cfg.gate.changePct;
    if (below && down >= cfg.gate.downDays) return {regime: "noShort", allowBuy: true, allowSell: false};
    if (above && change > pct) return {regime: "bull", allowBuy: true, allowSell: false};
    if (below && change < -pct) return {regime: "bear", allowBuy: false, allowSell: true};
    if (Math.abs(change) <= pct) return {regime: "range", allowBuy: false, allowSell: false};
    return {regime: "default", allowBuy: false, allowSell: false};
};

const evalDirection = (daily, dayStart) => {
    const closes = daily.filter(d => d.t < dayStart).map(d => d.c);
    if (closes.length < cfg.coin.maPeriod + 1) return null;
    const ma = calcMA(closes, cfg.coin.maPeriod);
    const close = closes[closes.length - 1];
    return close > ma ? "buy" : (close < ma ? "sell" : null);
};

/** 资金流指数代理：本根成交额 / 近 20 根成交额均值 */
const flowIndex = (ks, i) => {
    const cur = ks[i].q > 0 ? ks[i].q : ks[i].v;
    const base = ks.slice(Math.max(0, i - cfg.entry.flowBasePeriod), i).map(k => (k.q > 0 ? k.q : k.v));
    if (base.length < 5) return null;
    const avg = base.reduce((s, v) => s + v, 0) / base.length;
    return avg > 0 ? cur / avg : null;
};

const detect = (ks, i, direction) => {
    const look = cfg.entry.wickLookback;
    if (i < Math.max(look + 2, cfg.entry.atrPeriod + 1)) return null;
    const bar = ks[i];
    const prev = ks[i - 1];
    const flows = [flowIndex(ks, i - 2), flowIndex(ks, i - 1), flowIndex(ks, i)];
    if (flows.some(f => f === null || f <= cfg.entry.flowThreshold)) return null;
    const volField = cfg.entry.volumeField === "q" ? "q" : "v";
    if (!(bar[volField] > cfg.entry.volumeMultiplier * prev[volField])) return null;

    const window = ks.slice(i - look, i);
    const atr = calcATR(ks.slice(Math.max(0, i - cfg.entry.atrPeriod - 20), i + 1), cfg.entry.atrPeriod);
    if (!atr) return null;

    if (direction === "buy") {
        const low = Math.min(...window.map(k => k.l));
        if (!(bar.l < low && bar.c > low)) return null;
    } else {
        const high = Math.max(...window.map(k => k.h));
        if (!(bar.h > high && bar.c < high)) return null;
    }
    return {atr};
};

const runSymbol = async (symbol) => {
    const [bars, daily] = await Promise.all([
        fetchKlines(symbol, "30m", BARS),
        fetchKlines(symbol, "1d", 250),
    ]);
    const trades = [];
    let equity = EQUITY0;
    let open = null;
    let lastGateDay = null;
    let gate = {regime: "default", allowBuy: false, allowSell: false};

    for (let i = 200; i < bars.length; i++) {
        const bar = bars[i];

        if (open) {
            open.barsHeld = open.barsHeld || 0;
            const {actions, state} = stepTrade({
                trade: open.state,
                bar: {o: bar.o, h: bar.h, l: bar.l, c: bar.c},
                cfg: cfg.exit,
                emaNow: calcMA(bars.slice(Math.max(0, i - 60), i + 1).map(k => k.c), cfg.exit.trailEmaPeriod),
            });
            open.state = state;
            const closeAction = actions.find(a => a.type === "closeAll");
            if (closeAction) {
                const pnlR = state.realizedR;
                const pnlUsdt = pnlR * open.riskUsdt;
                equity += pnlUsdt;
                trades.push({
                    symbol, direction: open.state.direction, entryTime: open.entryTime, exitTime: bar.t,
                    entry: open.state.entryPrice, exit: closeAction.price, r: pnlR, pnlUsdt,
                    reason: closeAction.reason, bars: state.barsHeld, leverage: open.leverage,
                });
                open = null;
                continue;
            }
        }

        if (!open) {
            const dayStart = Math.floor(bar.t / 86400000) * 86400000;
            if (lastGateDay !== dayStart) {
                lastGateDay = dayStart;
                gate = evalGate(daily, dayStart);
            }
            if (!gate.allowBuy && !gate.allowSell) continue;
            const dir = evalDirection(daily, dayStart);
            if (!dir) continue;
            if (dir === "buy" && !gate.allowBuy) continue;
            if (dir === "sell" && !gate.allowSell) continue;

            const hit = detect(bars, i, dir);
            if (!hit) continue;

            const entry = bar.c;
            const maxDist = cfg.exit.maxStopAtrMultiple * hit.atr;
            let stop = dir === "buy" ? bar.l - cfg.exit.stopAtrMultiple * hit.atr : bar.h + cfg.exit.stopAtrMultiple * hit.atr;
            if (Math.abs(entry - stop) > maxDist) stop = dir === "buy" ? entry - maxDist : entry + maxDist;
            if (dir === "buy" ? stop >= entry : stop <= entry) continue;

            const sizing = computeSizing({
                equity, entryPrice: entry, stopPrice: stop, direction: dir,
                riskCfg: cfg.risk, exchangeMaxLeverage: 125,
            });
            if (!sizing.feasible) continue;

            open = {
                state: {
                    direction: dir, entryPrice: entry, rUnit: Math.abs(entry - stop),
                    costRate: sizing.costRate, initialStop: stop, currentStop: stop,
                    peakR: 0, partial1Done: false, partial2Done: false, barsHeld: 0,
                    qty: 1, initialQty: 1, realizedR: 0,
                },
                riskUsdt: sizing.riskUsdt,
                leverage: sizing.leverage,
                entryTime: bar.t,
            };
        }
    }
    return trades;
};

const stats = (trades) => {
    if (!trades.length) return {count: 0};
    const wins = trades.filter(t => t.pnlUsdt > 0);
    const grossWin = wins.reduce((s, t) => s + t.pnlUsdt, 0);
    const grossLoss = Math.abs(trades.filter(t => t.pnlUsdt <= 0).reduce((s, t) => s + t.pnlUsdt, 0));
    const totalR = trades.reduce((s, t) => s + t.r, 0);
    let peak = EQUITY0;
    let equity = EQUITY0;
    let maxDD = 0;
    trades.sort((a, b) => a.exitTime - b.exitTime).forEach(t => {
        equity += t.pnlUsdt;
        peak = Math.max(peak, equity);
        maxDD = Math.max(maxDD, (peak - equity) / peak * 100);
    });
    return {
        count: trades.length,
        winRate: wins.length / trades.length * 100,
        totalR,
        avgR: totalR / trades.length,
        profitFactor: grossLoss > 0 ? grossWin / grossLoss : Infinity,
        netPnl: equity - EQUITY0,
        returnPct: (equity - EQUITY0) / EQUITY0 * 100,
        maxDD,
        equity,
    };
};

const main = async () => {
    console.log(`SD 仿真：${SYMBOLS.join(",")} / ${BARS} 根 30M / 初始权益 ${EQUITY0}\n`);
    const all = [];
    for (const symbol of SYMBOLS) {
        const trades = await runSymbol(symbol);
        all.push(...trades);
        const s = stats(trades);
        console.log(`${symbol}: ${s.count} 笔 | 胜率 ${(s.winRate || 0).toFixed(1)}% | 总R ${(s.totalR || 0).toFixed(2)}`
            + ` | PF ${Number.isFinite(s.profitFactor) ? s.profitFactor.toFixed(2) : "∞"}`
            + ` | 收益 ${(s.returnPct || 0).toFixed(2)}% | 回撤 ${(s.maxDD || 0).toFixed(2)}%`);
        trades.forEach(t => console.log(`   ${new Date(t.entryTime).toISOString().slice(5, 16)} ${t.direction}`
            + ` @ ${t.entry.toFixed(2)} → ${t.exit.toFixed(2)} ${t.r >= 0 ? "+" : ""}${t.r.toFixed(2)}R (${t.reason}) ${t.bars}根 ${t.leverage}x`));
    }
    const s = stats(all.sort((a, b) => a.exitTime - b.exitTime));
    console.log(`\n合计：${s.count} 笔 | 胜率 ${(s.winRate || 0).toFixed(1)}% | 总R ${(s.totalR || 0).toFixed(2)}`
        + ` | PF ${Number.isFinite(s.profitFactor) ? s.profitFactor.toFixed(2) : "∞"}`
        + ` | 净收益 ${(s.netPnl || 0).toFixed(2)} USDT (${(s.returnPct || 0).toFixed(2)}%) | 最大回撤 ${(s.maxDD || 0).toFixed(2)}%`);
    console.log("\n注：资金流为成交额代理、按 K 线收盘成交、未计资金费率，仅用于验证机制，不代表实盘收益。");
};

main().catch(e => { console.error(e); process.exit(1); });
