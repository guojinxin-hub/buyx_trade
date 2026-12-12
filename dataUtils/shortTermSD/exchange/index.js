/**
 * SD 交易所适配器工厂
 *
 * 统一接口（engine.js 只依赖这组方法）：
 *   getSymbolMeta(symbol) -> {stepSize, tickSize, maxLeverage}
 *   getSymbolMeta / fetchEquity -> {equity, available}
 *   getPosition(symbol) -> null | {qty, entryPrice, direction, leverage, markPrice}
 *   getPositions()
 *   setLeverage(symbol, leverage)
 *   placeMarket(symbol, direction, qty) -> {orderId, fillPrice, qty}
 *   reducePosition(symbol, direction, qty) -> {orderId, fillPrice, qty}
 *   placeStop(symbol, direction, stopPrice, qty?) -> {orderId, price}
 *   cancelStops(symbol)
 *   getMarkPrice(symbol)
 *
 * verified 标记：true 表示调用口径已按现有生产代码核对；false 表示实盘前需人工验证，
 * 引擎在 dryRun=false 时会要求 account.verified=true 才放行。
 */
import {BinanceSDAdapter} from "./binance";
import {GateSDAdapter} from "./gate";
import {OKXSDAdapter} from "./okx";
import {BybitSDAdapter} from "./bybit";

const FACTORY = {
    Binance: BinanceSDAdapter,
    Gate: GateSDAdapter,
    OKX: OKXSDAdapter,
    Bybit: BybitSDAdapter,
};

export const SUPPORTED_EXCHANGES = Object.keys(FACTORY);

/**
 * 构造适配器
 *
 * 注意：这里传的是 userTradeOptions 里的**加密** apiKey/apiSecret，
 * 由各适配器构造函数内部自行 decrypt（与 binanceTrade.js 等既有调用保持一致）。
 * 不要在工厂层再解一次，否则会变成二次解密而报 "reading 'words'"。
 */
export const createSDAdapter = (account) => {
    const Cls = FACTORY[account?.belong];
    if (!Cls) throw new Error(`SD 暂不支持交易所 ${account?.belong}`);
    return new Cls({
        apiKey: account.apiKey,
        apiSecret: account.apiSecret,
        passphrase: account.passphrase,
        isTestnet: !!account.isTestnet,
    });
};

export const isAdapterVerified = (account) => {
    try {
        const adapter = createSDAdapter(account);
        return adapter.verified === true;
    } catch (error) {
        return false;
    }
};
