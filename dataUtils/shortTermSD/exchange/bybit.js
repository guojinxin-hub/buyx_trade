/**
 * SD 交易所适配器 —— Bybit USDT 线性永续
 *
 * ⚠️ verified=false：与 OKX 同理，实盘前需人工核对一次（尤其 trading-stop 的 tpslMode）。
 * 数量单位就是 base 币（qty），不需要换算张数。
 */
import {BybitClient} from "../../BybitFutures/BybitClient";
import {decrypt} from "../../utils";

const toSymbol = (symbol) => `${String(symbol).toUpperCase()}USDT`;

export class BybitSDAdapter {
    constructor({apiKey, apiSecret, isTestnet = false}) {
        this.exchange = "bybit";
        this.verified = false;
        this.client = new BybitClient({apiKey: decrypt(apiKey), secretKey: decrypt(apiSecret), isTestnet});
        this.instrumentCache = new Map();
    }

    async getInstrument(symbol) {
        const sym = toSymbol(symbol);
        if (this.instrumentCache.has(sym)) return this.instrumentCache.get(sym);
        const info = await this.client.getInstrumentInfo(sym);
        const meta = {
            symbol: sym,
            stepSize: Number(info?.lotSizeFilter?.qtyStep) || 0.001,
            tickSize: Number(info?.priceFilter?.tickSize) || 0.01,
            maxLeverage: Number(info?.leverageFilter?.maxLeverage) || 10,
        };
        this.instrumentCache.set(sym, meta);
        return meta;
    }

    async getSymbolMeta(symbol) {
        const meta = await this.getInstrument(symbol);
        return {...meta, quantityPrecision: 0};
    }

    async fetchEquity() {
        const balance = await this.client.getAccountBalance("USDT");
        return {
            equity: Number(balance.walletBalance || balance.total) || 0,
            available: Number(balance.available) || 0,
            raw: balance,
        };
    }

    async getPositions() {
        const rows = await this.client.getPositions();
        return (Array.isArray(rows) ? rows : [])
            .filter(p => Number(p.size) > 0)
            .map(p => ({
                symbol: String(p.symbol || "").replace("USDT", ""),
                qty: Number(p.size),
                direction: String(p.side).toLowerCase() === "buy" ? "buy" : "sell",
                entryPrice: Number(p.avgPrice) || 0,
                leverage: Number(p.leverage) || 1,
                markPrice: Number(p.markPrice) || 0,
            }));
    }

    async getPosition(symbol) {
        const rows = await this.getPositions();
        return rows.find(r => r.symbol === String(symbol).toUpperCase()) || null;
    }

    async setLeverage(symbol, leverage) {
        const meta = await this.getInstrument(symbol);
        await this.client.setLeverage(meta.symbol, Math.min(Number(leverage), meta.maxLeverage));
        return true;
    }

    async placeMarket(symbol, direction, qty) {
        const meta = await this.getInstrument(symbol);
        const res = await this.client.placeOrder({
            symbol: meta.symbol,
            side: direction === "buy" ? "Buy" : "Sell",
            orderType: "Market",
            qty: String(qty),
            positionIdx: 0,
        });
        const orderId = res?.orderId ? String(res.orderId) : "";
        const fillPrice = await this.getMarkPrice(symbol).catch(() => 0);
        return {orderId, fillPrice, qty: Number(qty)};
    }

    async reducePosition(symbol, direction, qty) {
        const meta = await this.getInstrument(symbol);
        const res = await this.client.placeOrder({
            symbol: meta.symbol,
            side: direction === "buy" ? "Sell" : "Buy",
            orderType: "Market",
            qty: String(qty),
            positionIdx: 0,
            reduceOnly: true,
        });
        return {
            orderId: res?.orderId ? String(res.orderId) : "",
            fillPrice: await this.getMarkPrice(symbol).catch(() => 0),
            qty: Number(qty),
        };
    }

    /** Bybit 用持仓止盈止损（position-level），不需要数量 */
    async placeStop(symbol, direction, stopPrice) {
        const meta = await this.getInstrument(symbol);
        await this.cancelStops(symbol);
        const res = await this.client.setTradingStop({
            symbol: meta.symbol,
            side: direction === "buy" ? "Buy" : "Sell",
            positionIdx: 0,
            stopLoss: String(stopPrice),
        });
        return {orderId: res?.orderId ? String(res.orderId) : "", price: Number(stopPrice)};
    }

    /** Bybit 的止损挂在持仓上，撤单等同于把 stopLoss 置空 */
    async cancelStops(symbol) {
        const meta = await this.getInstrument(symbol);
        try {
            await this.client.setTradingStop({
                symbol: meta.symbol,
                side: "Buy",
                positionIdx: 0,
                stopLoss: "0",
            });
        } catch (error) {
            console.warn(`[SD-TRADE] ${symbol} 清空 Bybit 止损失败（忽略）: ${error.message}`);
        }
    }

    async getMarkPrice(symbol) {
        const meta = await this.getInstrument(symbol);
        const res = await this.client.getTicker(meta.symbol);
        const row = res?.result?.list?.[0] || res?.list?.[0];
        return Number(row?.lastPrice) || 0;
    }
}
