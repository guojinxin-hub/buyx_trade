/**
 * SD 交易所适配器 —— 币安 U 本位永续（已核对）
 *
 * 只做 SD 需要的原子操作：查权益/持仓、设杠杆、市价开仓、市价减仓、挂止损、撤止损。
 * 不复用 binanceTrade.js 里的通用下单函数——那套会读 userOptions 的 maxVolume/leverage/stopLoss，
 * 还会写通用 TradeRecord、按加仓规则加仓，这些都跟 SD 的独立风控冲突。
 */
import BinanceFuturesTrade from "../../BinanceFutures/BinanceFuturesTrade";
import {decrypt} from "../../utils";

const toSymbol = (symbol) => `${String(symbol).toUpperCase()}USDT`;

export class BinanceSDAdapter {
    constructor({apiKey, apiSecret, isTestnet = false}) {
        this.exchange = "binance";
        this.verified = true;
        this.trader = new BinanceFuturesTrade(decrypt(apiKey), decrypt(apiSecret), isTestnet);
        this.client = this.trader.client;
        this.symbolInfoCache = new Map();
    }

    async getSymbolMeta(symbol) {
        const key = toSymbol(symbol);
        if (this.symbolInfoCache.has(key)) return this.symbolInfoCache.get(key);
        const symbols = await this.trader.getSymbolInfo();
        const info = (symbols || []).find(s => s.symbol === key);
        if (!info) throw new Error(`币安找不到合约 ${key}`);
        const lotSize = (info.filters || []).find(f => f.filterType === "LOT_SIZE");
        const priceFilter = (info.filters || []).find(f => f.filterType === "PRICE_FILTER");
        const meta = {
            symbol: key,
            stepSize: Number(lotSize?.stepSize) || 0.001,
            tickSize: Number(priceFilter?.tickSize) || 0.01,
            quantityPrecision: Number(info.quantityPrecision) || 3,
            maxLeverage: 125, // 实际上限由账户档位决定，SD 侧另有 10x 上限
        };
        this.symbolInfoCache.set(key, meta);
        return meta;
    }

    async fetchEquity() {
        const acc = await this.client.getAccountInfo();
        const wallet = Number(acc.totalWalletBalance) || 0;
        const upl = Number(acc.totalUnrealizedProfit) || 0;
        return {equity: wallet + upl, available: Number(acc.availableBalance) || 0, raw: acc};
    }

    async getPosition(symbol) {
        const acc = await this.client.getAccountInfo();
        const row = (acc.positions || []).find(p => p.symbol === toSymbol(symbol));
        if (!row) return null;
        const amt = Number(row.positionAmt) || 0;
        if (amt === 0) return null;
        return {
            symbol,
            qty: Math.abs(amt),
            direction: amt > 0 ? "buy" : "sell",
            entryPrice: Number(row.entryPrice) || 0,
            leverage: Number(row.leverage) || 1,
            markPrice: Number(row.markPrice) || 0,
            unrealizedPnl: Number(row.unrealizedProfit) || 0,
        };
    }

    async getPositions() {
        const acc = await this.client.getAccountInfo();
        return (acc.positions || [])
            .filter(p => Number(p.positionAmt) !== 0)
            .map(p => ({
                symbol: p.symbol.replace("USDT", ""),
                qty: Math.abs(Number(p.positionAmt)),
                direction: Number(p.positionAmt) > 0 ? "buy" : "sell",
                entryPrice: Number(p.entryPrice) || 0,
                leverage: Number(p.leverage) || 1,
                markPrice: Number(p.markPrice) || 0,
            }));
    }

    async setLeverage(symbol, leverage) {
        await this.client.setLeverage(toSymbol(symbol), Number(leverage));
        return true;
    }

    async placeMarket(symbol, direction, qty) {
        const sym = toSymbol(symbol);
        const side = direction === "buy" ? "BUY" : "SELL";
        const order = await this.client.placeMarketOrder(sym, side, Number(qty), false);
        const orderId = order?.orderId;
        let fillPrice = Number(order?.avgPrice) || 0;
        if (!fillPrice && orderId) {
            fillPrice = await this.client.getOrderAvgPrice(sym, orderId).catch(() => 0);
        }
        return {
            orderId: orderId ? String(orderId) : "",
            fillPrice,
            qty: Number(order?.executedQty) || Number(qty),
        };
    }

    /** 全平（reduceOnly 市价） */
    async reducePosition(symbol, direction, qty) {
        const sym = toSymbol(symbol);
        const side = direction === "buy" ? "SELL" : "BUY";
        const order = await this.client.placeMarketOrder(sym, side, Number(qty), true);
        const orderId = order?.orderId;
        let fillPrice = Number(order?.avgPrice) || 0;
        if (!fillPrice && orderId) {
            fillPrice = await this.client.getOrderAvgPrice(sym, orderId).catch(() => 0);
        }
        return {
            orderId: orderId ? String(orderId) : "",
            fillPrice,
            qty: Number(order?.executedQty) || Number(qty),
        };
    }

    /** 挂止损（STOP_MARKET + closePosition，触发后平掉该合约剩余仓位） */
    async placeStop(symbol, direction, stopPrice) {
        const sym = toSymbol(symbol);
        const side = direction === "buy" ? "SELL" : "BUY";
        await this.cancelStops(symbol);
        const order = await this.client.placeAlgoOrder(sym, {
            side,
            type: "STOP_MARKET",
            triggerPrice: Number(stopPrice),
            closePosition: "true",
        });
        return {orderId: order?.orderId ? String(order.orderId) : "", price: Number(stopPrice)};
    }

    /** 撤掉该合约所有条件单（SD 账户应独立，避免误撤其它策略的止盈止损） */
    async cancelStops(symbol) {
        try {
            await this.client.cancelAllAlgoOpenOrders(toSymbol(symbol));
        } catch (error) {
            console.warn(`[SD-TRADE] ${symbol} 撤销币安条件单失败（忽略）: ${error.message}`);
        }
    }

    async getMarkPrice(symbol) {
        return await this.client.getCurrentPrice(toSymbol(symbol));
    }
}
