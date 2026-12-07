/**
 * SD 交易所适配器 —— Gate USDT 永续（已核对，沿用 gate-api SDK 既有调用口径）
 *
 * Gate 的数量单位是"张"，需要 quantoMultiplier 换算：张数 = base 数量 / 合约乘数。
 * 止损用价格触发单（close-long/short-position, size=0 close=true），触发后平掉该合约全部持仓。
 */
import {formatPrice} from "../../formatPrice";
import {decrypt} from "../../utils";

const GateApi = require("gate-api");
const SETTLE = "usdt";

const toContract = (symbol) => `${String(symbol).toUpperCase()}_USDT`;

const createFuturesApi = ({apiKey, apiSecret, isTestnet}) => {
    const client = new GateApi.ApiClient();
    client.setApiKeySecret(decrypt(apiKey), decrypt(apiSecret));
    client.basePath = isTestnet
        ? (process.env.TRADE_TEST_API_URL || "https://api-testnet.gateapi.io/api/v4")
        : (process.env.TRADE_API_URL || "https://api.gateio.ws/api/v4");
    return new GateApi.FuturesApi(client);
};

export class GateSDAdapter {
    constructor({apiKey, apiSecret, isTestnet = false}) {
        this.exchange = "gate";
        this.verified = true;
        this.api = createFuturesApi({apiKey, apiSecret, isTestnet});
        this.contractCache = new Map();
    }

    async getContract(symbol) {
        const key = toContract(symbol);
        if (this.contractCache.has(key)) return this.contractCache.get(key);
        const res = await this.api.getFuturesContract(SETTLE, key);
        const body = res?.body || {};
        const meta = {
            symbol: key,
            multiplier: Number(body.quantoMultiplier) || 1,
            stepSize: Number(body.quantoMultiplier) || 1,   // 张数只能是整数
            tickSize: Number(body.orderPriceRound) || 0.01,
            maxLeverage: Number(body.leverageMax) || 10,
            markPrice: Number(body.markPrice) || 0,
        };
        this.contractCache.set(key, meta);
        return meta;
    }

    async getSymbolMeta(symbol) {
        const meta = await this.getContract(symbol);
        return {...meta, quantityPrecision: 0};
    }

    async fetchEquity() {
        const res = await this.api.listFuturesAccounts(SETTLE);
        const body = res?.body || {};
        const total = Number(body.total) || 0;
        const upl = Number(body.unrealisedPnl ?? body.unrealised_pnl) || 0;
        return {equity: total + upl, available: Number(body.available) || 0, raw: body};
    }

    async getPositions() {
        const res = await this.api.listPositions(SETTLE);
        const rows = Array.isArray(res?.body) ? res.body : [];
        return rows.filter(p => Number(p.size) !== 0).map(p => ({
            symbol: String(p.contract || "").replace("_USDT", ""),
            qtyContracts: Math.abs(Number(p.size)),
            direction: Number(p.size) > 0 ? "buy" : "sell",
            entryPrice: Number(p.entryPrice) || 0,
            leverage: Number(p.leverage) || 1,
            markPrice: Number(p.markPrice) || 0,
        }));
    }

    async getPosition(symbol) {
        const meta = await this.getContract(symbol);
        const rows = await this.getPositions();
        const row = rows.find(r => r.symbol === String(symbol).toUpperCase());
        if (!row) return null;
        return {...row, qty: row.qtyContracts * meta.multiplier};
    }

    async setLeverage(symbol, leverage) {
        const meta = await this.getContract(symbol);
        const lev = String(Math.min(Number(leverage), meta.maxLeverage));
        await this.api.updatePositionLeverage(SETTLE, meta.symbol, lev, {});
        return true;
    }

    async placeMarket(symbol, direction, qty) {
        const meta = await this.getContract(symbol);
        const contracts = Math.floor(Number(qty) / meta.multiplier);
        if (contracts <= 0) throw new Error(`Gate ${symbol} 下单张数不足 1 张`);
        const res = await this.api.createFuturesOrder(SETTLE, {
            contract: meta.symbol,
            size: direction === "buy" ? contracts : -contracts,
            price: "0",
            tif: "ioc",
        }, {});
        const body = res?.body || {};
        return {
            orderId: body.id ? String(body.id) : "",
            fillPrice: Number(body.fillPrice) || 0,
            qty: Number(body.size ? Math.abs(body.size) : contracts) * meta.multiplier,
        };
    }

    async reducePosition(symbol, direction, qty) {
        const meta = await this.getContract(symbol);
        const contracts = Math.floor(Number(qty) / meta.multiplier);
        if (contracts <= 0) return {orderId: "", fillPrice: 0, qty: 0};
        // 方向取反即为减仓；同时带 reduceOnly，双保险
        const res = await this.api.createFuturesOrder(SETTLE, {
            contract: meta.symbol,
            size: direction === "buy" ? -contracts : contracts,
            price: "0",
            tif: "ioc",
            reduceOnly: true,
        }, {});
        const body = res?.body || {};
        return {
            orderId: body.id ? String(body.id) : "",
            fillPrice: Number(body.fillPrice) || 0,
            qty: contracts * meta.multiplier,
        };
    }

    async placeStop(symbol, direction, stopPrice) {
        const meta = await this.getContract(symbol);
        const price = formatPrice(String(stopPrice), meta.tickSize);
        await this.cancelStops(symbol);
        const res = await this.api.createPriceTriggeredOrder(SETTLE, {
            initial: {
                contract: meta.symbol,
                size: 0,
                price: "0",
                reduceOnly: true,
                close: true,
                tif: "ioc",
            },
            trigger: {
                strategyType: 0,
                priceType: 0,
                price,
                rule: direction === "buy" ? 2 : 1,
            },
            orderType: direction === "buy" ? "close-long-position" : "close-short-position",
        });
        const body = res?.body || {};
        return {orderId: body.id ? String(body.id) : "", price: Number(price)};
    }

    async cancelStops(symbol) {
        const meta = await this.getContract(symbol);
        try {
            const res = await this.api.listPriceTriggeredOrders(SETTLE, "open", {contract: meta.symbol});
            const rows = Array.isArray(res?.body) ? res.body : [];
            for (const row of rows) {
                if (row.orderType !== "close-long-position" && row.orderType !== "close-short-position") continue;
                await this.api.cancelPriceTriggeredOrder(SETTLE, row.id);
                await new Promise(resolve => setTimeout(resolve, 150));
            }
        } catch (error) {
            console.warn(`[SD-TRADE] ${symbol} 撤销 Gate 条件单失败（忽略）: ${error.message}`);
        }
    }

    async getMarkPrice(symbol) {
        const meta = await this.getContract(symbol);
        return meta.markPrice || 0;
    }
}
