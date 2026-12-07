/**
 * SD 交易侧行情（30M K 线 / EMA20 / 最新价）
 *
 * 交易服务自己取数，不依赖引擎：引擎挂了、重发信号滞后，已开仓的止损/止盈管理照样能跑。
 * 数据源与引擎一致：币安 U 本位永续 → Gate 永续。
 */
import axios from "axios";

const BINANCE_FAPI = process.env.SD_BINANCE_FAPI_URL || "https://fapi.binance.com";
const GATE_API = process.env.SD_GATE_API_URL || "https://api.gateio.ws/api/v4";
const BAR_MS = 30 * 60 * 1000;
const CACHE_TTL_MS = 20 * 1000;

const cache = new Map();

const toKline = (o, h, l, c, v, q, t) => {
    const k = {t: Number(t), o: Number(o), h: Number(h), l: Number(l), c: Number(c), v: Number(v), q: Number(q)};
    if ([k.t, k.o, k.h, k.l, k.c, k.v].some(n => !Number.isFinite(n) || n <= 0)) return null;
    return k;
};

/** 取 30M K 线（升序，含进行中最后一根） */
export const getKlines30m = async (symbol, limit = 200) => {
    const key = `k15:${symbol}:${limit}`;
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.data;

    try {
        const res = await axios.get(`${BINANCE_FAPI}/fapi/v1/klines`, {
            params: {symbol: `${String(symbol).toUpperCase()}USDT`, interval: "30m", limit},
            timeout: 12000,
        });
        const rows = (Array.isArray(res.data) ? res.data : [])
            .map(item => toKline(item[1], item[2], item[3], item[4], item[5], item[7], item[0]))
            .filter(Boolean);
        if (rows.length >= 20) {
            cache.set(key, {at: Date.now(), data: rows});
            return rows;
        }
    } catch (error) {
        console.warn(`[SD-TRADE] ${symbol} 币安 30M K线失败: ${error.message}`);
    }

    try {
        const res = await axios.get(`${GATE_API}/futures/usdt/candlesticks`, {
            params: {contract: `${String(symbol).toUpperCase()}_USDT`, interval: "30m", limit},
            timeout: 12000,
        });
        const rows = (Array.isArray(res.data) ? res.data : [])
            .map(item => toKline(item.o, item.h, item.l, item.c, item.v, item.sum, Number(item.t) * 1000))
            .filter(Boolean)
            .sort((a, b) => a.t - b.t);
        if (rows.length) {
            cache.set(key, {at: Date.now(), data: rows});
            return rows;
        }
    } catch (error) {
        console.warn(`[SD-TRADE] ${symbol} Gate 30M K线失败: ${error.message}`);
    }
    return [];
};

/** 只保留已收盘 K 线 */
export const closedKlines = (klines, now = Date.now()) => (
    (klines || []).filter(k => k.t + BAR_MS <= now)
);

/** 最近一根已收盘 30M 的开始时间 */
export const lastClosedBarTime = (now = Date.now()) => Math.floor(now / BAR_MS) * BAR_MS - BAR_MS;

/** EMA 末值 */
export const emaLast = (values, period) => {
    const p = Number(period);
    if (!Array.isArray(values) || values.length < p || p <= 0) return null;
    const k = 2 / (p + 1);
    let ema = values.slice(0, p).reduce((s, v) => s + Number(v), 0) / p;
    for (let i = p; i < values.length; i++) {
        ema = Number(values[i]) * k + ema * (1 - k);
    }
    return Number.isFinite(ema) ? ema : null;
};

/** 最新价 */
export const getMarkPrice = async (symbol) => {
    try {
        const res = await axios.get(`${BINANCE_FAPI}/fapi/v1/ticker/price`, {
            params: {symbol: `${String(symbol).toUpperCase()}USDT`},
            timeout: 10000,
        });
        const price = Number(res.data?.price);
        if (Number.isFinite(price) && price > 0) return price;
    } catch (error) {
        // 安静降级到 Gate
    }
    try {
        const res = await axios.get(`${GATE_API}/futures/usdt/tickers`, {timeout: 10000});
        const row = (Array.isArray(res.data) ? res.data : [])
            .find(t => t.contract === `${String(symbol).toUpperCase()}_USDT`);
        const price = Number(row?.last);
        if (Number.isFinite(price) && price > 0) return price;
    } catch (error) {
        console.warn(`[SD-TRADE] ${symbol} 取价失败: ${error.message}`);
    }
    return null;
};

export const BAR_MS_CONST = BAR_MS;
