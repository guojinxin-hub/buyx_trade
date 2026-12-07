/**
 * SD 交易所适配器 —— OKX USDT 永续
 *
 * ⚠️ verified=false：调用口径照搬 OKXFuturesClient 现有方法，但 SD 的"分批减仓 + 条件止损"
 * 组合尚未在实盘账户上核对过。实盘前必须在 shortTermSDAccount.verified 置 true 才会下单，
 * 并用最小仓位验证一次开仓/减仓/移动止损。
 *
 * OKX 数量单位是"张"：张数 = base 数量 / ctVal。
 */
import {OKXClient} from "../../OKXFutures/OKXFuturesClient";
import {decrypt} from "../../utils";

const toInstId = (symbol) => `${String(symbol).toUpperCase()}-USDT-SWAP`;

export class OKXSDAdapter {
    constructor({apiKey, apiSecret, passphrase, isTestnet = false}) {
        this.exchange = "okx";
        this.verified = false;
        this.client = new OKXClient({
            apiKey: decrypt(apiKey),
            secretKey: decrypt(apiSecret),
            passphrase: decrypt(passphrase || ""),
            isSimulated: isTestnet,
        });
        this.instrumentCache = new Map();
    }

    async getInstrument(symbol) {
        const instId = toInstId(symbol);
        if (this.instrumentCache.has(instId)) return this.instrumentCache.get(instId);
        const raw = await this.client.getInstrumentInfo(instId);
        const info = raw?.data?.[0] || raw;
        const meta = {
            instId,
            ctVal: Number(info?.ctVal) || 1,
            lotSz: Number(info?.lotSz) || 1,
            tickSz: Number(info?.tickSz) || 0.1,
            maxLeverage: Number(info?.lever) || 10,
        };
        this.instrumentCache.set(instId, meta);
        return meta;
    }

    async getSymbolMeta(symbol) {
        const meta = await this.getInstrument(symbol);
        return {
            symbol: meta.instId,
            stepSize: meta.lotSz * meta.ctVal,
            tickSize: meta.tickSz,
            maxLeverage: meta.maxLeverage,
            quantityPrecision: 0,
        };
    }

    async fetchEquity() {
        const balance = await this.client.getAccountBalance("USDT");
        return {
            equity: Number(balance.total) || 0,
            available: Number(balance.available) || 0,
            raw: balance,
        };
    }

    async getPositions() {
        const rows = await this.client.getPositions();
        return (Array.isArray(rows) ? rows : [])
            .filter(p => Math.abs(Number(p.pos) || 0) > 0)
            .map(p => {
                const contracts = Math.abs(Number(p.pos));
                return {
                    symbol: String(p.instId || "").replace("-USDT-SWAP", ""),
                    qtyContracts: contracts,
                    direction: Number(p.pos) > 0 ? "buy" : "sell",
                    entryPrice: Number(p.avgPx) || 0,
                    leverage: Number(p.lever) || 1,
                    markPrice: Number(p.markPx) || 0,
                };
            });
    }

    async getPosition(symbol) {
        const meta = await this.getInstrument(symbol);
        const rows = await this.getPositions();
        const row = rows.find(r => r.symbol === String(symbol).toUpperCase());
        if (!row) return null;
        return {...row, qty: row.qtyContracts * meta.ctVal};
    }

    async setLeverage(symbol, leverage) {
        const meta = await this.getInstrument(symbol);
        await this.client.setLeverage(meta.instId, Math.min(Number(leverage), meta.maxLeverage), "cross", "net");
        return true;
    }

    async placeMarket(symbol, direction, qty) {
        const meta = await this.getInstrument(symbol);
        const sz = Math.floor(Number(qty) / meta.ctVal);
        if (sz <= 0) throw new Error(`OKX ${symbol} 下单张数不足 1 张`);
        const res = await this.client.placeOrder({
            instId: meta.instId,
            tdMode: "cross",
            side: direction,
            posSide: "net",
            ordType: "market",
            sz,
        });
        const data = res?.data?.[0] || res || {};
        return {
            orderId: data.ordId ? String(data.ordId) : "",
            fillPrice: Number(data.avgPx) || 0,
            qty: sz * meta.ctVal,
        };
    }

    async reducePosition(symbol, direction, qty) {
        const meta = await this.getInstrument(symbol);
        const sz = Math.floor(Number(qty) / meta.ctVal);
        if (sz <= 0) return {orderId: "", fillPrice: 0, qty: 0};
        const res = await this.client.placeOrder({
            instId: meta.instId,
            tdMode: "cross",
            side: direction === "buy" ? "sell" : "buy",
            posSide: "net",
            ordType: "market",
            sz,
            reduceOnly: true,
        });
        const data = res?.data?.[0] || res || {};
        return {
            orderId: data.ordId ? String(data.ordId) : "",
            fillPrice: Number(data.avgPx) || 0,
            qty: sz * meta.ctVal,
        };
    }

    async placeStop(symbol, direction, stopPrice, qty) {
        const meta = await this.getInstrument(symbol);
        await this.cancelStops(symbol);
        const sz = Math.floor(Number(qty) / meta.ctVal);
        const res = await this.client.placeAlgoOrder({
            instId: meta.instId,
            side: direction === "buy" ? "sell" : "buy",
            sz,
            reduceOnly: true,
            stopLoss: Number(stopPrice),
            triggerPxType: "mark",
        });
        const data = res?.data?.[0] || res || {};
        return {orderId: data.algoId ? String(data.algoId) : "", price: Number(stopPrice)};
    }

    async cancelStops(symbol) {
        const meta = await this.getInstrument(symbol);
        try {
            const algos = await this.client.getAlgoOrders(meta.instId);
            if (algos && algos.length) {
                await this.client.cancelAlgoOrders(algos.map(a => ({instId: a.instId, algoId: a.algoId})));
            }
        } catch (error) {
            console.warn(`[SD-TRADE] ${symbol} 撤销 OKX 条件单失败（忽略）: ${error.message}`);
        }
    }

    async getMarkPrice(symbol) {
        const meta = await this.getInstrument(symbol);
        const res = await this.client.getTicker(meta.instId);
        const row = res?.data?.[0] || res;
        return Number(row?.last) || 0;
    }
}
