/**
 * 限价委托单管理器（定时任务，默认每 60 秒）
 *
 * 背景：engine 把推荐改成"带价格+方向的委托单"——
 *   - 限价策略：entryType=limit，不追突破。X/J/L 做多=1D MA20×买入系数、做空=1D MA20×卖出系数（系数后台可配），C 取4日高低中值
 *   - 顺势策略（fundFlowTrend）：entryType=market，允许突破入场（本管理器不处理）
 *
 * 限价单可能长时间不成交，因此需要独立管理：
 *
 * 1. 成交后补挂止盈止损
 *    - Gate / Binance：下单接口不支持随限价单附带止盈止损（无持仓时交易所拒绝平仓条件单），
 *      必须在检测到持仓后按实际持仓均价补挂
 *    - OKX / Bybit / Bitget：下单时已附带止盈止损（成交后自动生效），这里只做成交状态登记
 * 2. 24 小时未成交自动撤单
 * 3. 当日推荐出现反向方向时撤销未成交挂单，避免过期信号反向成交
 *
 * 只处理 orderType='limit' 且 status='pending' 的交易记录，市价单与加仓单不受影响。
 */
import {UserTradeOptionsModel} from "buydip_scheme/scheme/userTradeOptions";
import {TradeRecordModel} from "buydip_scheme/scheme/tradeRecord";
import {OverallRecModel} from "buydip_scheme";
import moment from "moment";
import {LIMIT_ORDER_TTL_MS} from "./limitEntryPrice";
import {getUserPositions} from "./apiTrade";
import {decrypt} from "./utils";
import {cancelGateOrder, getGateOpenOrders, placeGateProtection} from "./gateTrade";
import BinanceFuturesTrade from "./BinanceFutures/BinanceFuturesTrade";
import OKXFuturesTrader from "./OKXFutures/OKXFuturesTrade";
import BybitFuturesTrader from "./BybitFutures/BybitFuturesTrade";
import BitgetFuturesTrade from "./BitgetFutures/BitgetFuturesTrade";

const CHECK_INTERVAL = 60 * 1000;

const logger = {
    info: (...args) => console.log('[限价入场]', new Date().toISOString(), ...args),
    warn: (...args) => console.warn('[限价入场]', new Date().toISOString(), ...args),
    error: (...args) => console.error('[限价入场]', new Date().toISOString(), ...args)
};

/**
 * 统一币种格式：去掉各交易所的后缀，便于与交易记录里的 symbol 对齐
 */
const normalizeSymbol = (symbol) => String(symbol || '')
    .toUpperCase()
    .replace('-USDT-SWAP', '')
    .replace('USDT_UMCBL', '')
    .replace('_USDT', '')
    .replace(/USDT$/, '');

/**
 * 判断两个委托价是否属于同一档（交易所精度/浮点误差内视为相同）
 */
export const isSameLimitPrice = (a, b) => {
    const x = Number(a);
    const y = Number(b);
    if (!(x > 0) || !(y > 0)) return false;
    return Math.abs(x - y) / y < 0.001;
};

/**
 * 判断撤单失败是否为"订单已不存在"类错误。
 * 这类错误说明交易所侧挂单已经没了，本地 pending 记录是孤儿，可安全关闭自愈，
 * 避免每轮重复踩同一个撤单失败、进而阻断 LS 市价入场。
 */
const isOrderAlreadyGone = (error) => {
    const label = String(error?.response?.data?.label || '');
    const message = String(error?.response?.data?.message || error?.message || '');
    if (/ORDER_NOT_FOUND|ORDER_CLOSED|ORDER_CANCELLED|ORDER_FINISHED|INVALID_ORDER_ID/i.test(label)) return true;
    return /order\s+(not\s+found|not\s+exist)|already\s+(closed|cancelled|finished)/i.test(message);
};

/**
 * 取交易所挂单对应的币种（统一成无后缀格式）
 */
const getOrderSymbol = (belong, order) => {
    switch (belong) {
        case 'Gate':
            return String(order.contract || '').replace('_USDT', '');
        case 'OKX':
            return String(order.instId || '').replace('-USDT-SWAP', '');
        default:
            return String(order.symbol || '');
    }
};

/**
 * 是否为"入场限价挂单"（排除只减仓/平仓单，避免误撤止盈止损）
 */
const isEntryLimitOrder = (belong, order) => {
    switch (belong) {
        case 'Gate':
            return !order.isReduceOnly && !order.reduceOnly && !order.isClose && !order.close
                && Number(order.price) > 0;
        case 'Binance':
            return String(order.type || '').toUpperCase() === 'LIMIT' && !order.reduceOnly;
        case 'OKX':
            return String(order.ordType || '').toLowerCase() === 'limit' && String(order.reduceOnly) !== 'true';
        case 'Bybit':
            return String(order.orderType || '').toLowerCase() === 'limit'
                && !order.reduceOnly
                && !order.stopOrderType
                && !(Number(order.triggerPrice) > 0);
        case 'Bitget':
            return String(order.orderType || '').toLowerCase() === 'limit'
                && String(order.tradeSide || '').toLowerCase() !== 'close'
                && String(order.reduceOnly || '').toUpperCase() !== 'YES';
        default:
            return false;
    }
};

const getOrderId = (order) => String(order.orderId || order.id || order.ordId || order.orderID || '');
const getOrderPrice = (order) => Number(order.price || order.px || 0);

/**
 * 构建各交易所的限价单操作适配器
 * @param {Object} userOption - 用户交易配置
 * @returns {Object|null}
 */
const createAdapter = (userOption) => {
    const {apiKey, apiSecret, isTestOption, passphrase, belong} = userOption;

    switch (belong) {
        case 'Gate': {
            return {
                // Gate 不支持随限价单附带止盈止损，成交后补挂
                needsDeferredProtection: true,
                async getOpenOrders() {
                    const {futuresApi, settle, orders} = await getGateOpenOrders(userOption);
                    return {orders, ctx: {futuresApi, settle}};
                },
                async cancelOrder(ctx, record) {
                    await cancelGateOrder({futuresApi: ctx.futuresApi, settle: ctx.settle, orderId: record.orderId});
                },
                async placeProtection(record, position) {
                    return placeGateProtection({
                        userOptions: userOption,
                        symbol: record.symbol,
                        direction: record.direction,
                        entryPrice: position.entryPrice
                    });
                }
            };
        }
        case 'Binance': {
            const trader = new BinanceFuturesTrade(decrypt(apiKey), decrypt(apiSecret), isTestOption);
            return {
                needsDeferredProtection: true,
                async getOpenOrders() {
                    const orders = await trader.getOpenOrders();
                    return {orders: orders || [], ctx: {trader}};
                },
                async cancelOrder(ctx, record) {
                    await ctx.trader.cancelOrder(`${record.symbol}USDT`, record.orderId);
                },
                async placeProtection(record, position) {
                    await ctxSafePlaceBinance(trader, record, position, userOption);
                    return true;
                }
            };
        }
        case 'OKX': {
            const trader = new OKXFuturesTrader({
                apiKey: decrypt(apiKey),
                secretKey: decrypt(apiSecret),
                passphrase,
                isSimulated: isTestOption
            });
            return {
                needsDeferredProtection: false, // attachAlgoOrds 随限价单附带
                async getOpenOrders() {
                    const orders = await trader.client.getOpenOrders();
                    return {orders: orders || [], ctx: {trader}};
                },
                async cancelOrder(ctx, record) {
                    await ctx.trader.client.cancelOrder(`${record.symbol}-USDT-SWAP`, record.orderId);
                },
                async placeProtection() {
                    return true;
                }
            };
        }
        case 'Bybit': {
            const trader = new BybitFuturesTrader({
                apiKey: decrypt(apiKey),
                secretKey: decrypt(apiSecret),
                isTestnet: isTestOption
            });
            return {
                needsDeferredProtection: false, // takeProfit/stopLoss 随限价单附带
                async getOpenOrders() {
                    const orders = await trader.client.getOpenOrders();
                    return {orders: orders || [], ctx: {trader}};
                },
                async cancelOrder(ctx, record) {
                    await ctx.trader.client.cancelOrder(`${record.symbol}USDT`, record.orderId);
                },
                async placeProtection() {
                    return true;
                }
            };
        }
        case 'Bitget': {
            const trader = new BitgetFuturesTrade({
                apiKey: decrypt(apiKey),
                secretKey: decrypt(apiSecret),
                passphrase,
                isSimulated: isTestOption
            });
            return {
                needsDeferredProtection: false, // presetStop*Price 随限价单附带
                async getOpenOrders() {
                    const orders = await trader.client.getPendingOrders();
                    return {orders: orders || [], ctx: {trader}};
                },
                async cancelOrder(ctx, record) {
                    await ctx.trader.client.cancelOrder(record.symbol, record.orderId);
                },
                async placeProtection() {
                    return true;
                }
            };
        }
        default:
            return null;
    }
};

/**
 * Binance 补挂止盈止损（按持仓方向换算 LONG/SHORT）
 */
const ctxSafePlaceBinance = async (trader, record, position, userOption) => {
    await trader.placeEntryProtection({
        symbol: `${record.symbol}USDT`,
        direction: record.direction === 'buy' ? 'LONG' : 'SHORT',
        entryPrice: position.entryPrice,
        takeProfitPercent: Number(userOption.takeProfit) || 0,
        stopLossPercent: Number(userOption.stopLoss) || 0
    });
};

/**
 * 下单前整理限价委托：保证同一账户同一币种同时只有一条入场挂单
 *
 * 1. 交易所上已有同价挂单 -> 保留旧单，本次不再重复挂
 * 2. 有其它价格的同币种挂单 -> 先撤销（跨用户配置共用同一账户也能撤到），再挂新单
 *
 * @param {Object} userOption - 用户交易配置
 * @param {Array} recommends - 待挂单的限价委托 [{symbol, direction, limitPrice}]
 * @returns {Promise<Array>} 实际需要挂单的委托列表
 */
export const prepareLimitEntryOrders = async (userOption, recommends) => {
    if (!Array.isArray(recommends) || recommends.length === 0) return [];

    const adapter = createAdapter(userOption);
    if (!adapter) return recommends;

    let openOrders = [];
    let ctx = null;
    try {
        const res = await adapter.getOpenOrders();
        openOrders = res.orders || [];
        ctx = res.ctx;
    } catch (e) {
        // 取不到挂单时保守处理：按原逻辑继续下单，避免整轮无法入场
        logger.warn(`${userOption.belong} 获取未成交挂单失败，跳过重复挂单检查:`, e.message);
        return recommends;
    }

    const openEntries = openOrders
        .filter(order => isEntryLimitOrder(userOption.belong, order))
        .map(order => ({
            symbol: normalizeSymbol(getOrderSymbol(userOption.belong, order)),
            orderId: getOrderId(order),
            price: getOrderPrice(order)
        }));

    const placeList = [];
    const cancelledOrderIds = [];

    for (const item of recommends) {
        const symbolKey = normalizeSymbol(item.symbol);
        const sameSymbolOrders = openEntries.filter(order => order.symbol === symbolKey);

        // 已有同价挂单：保留旧单，避免每轮撤单重挂（也避免短暂空仓）
        const samePriceOrder = sameSymbolOrders.find(order => isSameLimitPrice(order.price, item.limitPrice));
        if (samePriceOrder) {
            // 旧记录若被误关（如随持仓平仓被标成 closed），重新纳管，避免成为无人管理的孤儿挂单
            try {
                await TradeRecordModel.updateMany(
                    {orderId: samePriceOrder.orderId, status: {$ne: 'pending'}},
                    {$set: {status: 'pending'}}
                );
            } catch (e) {
                logger.warn(`${item.symbol}（${userOption.belong}）恢复挂单记录状态失败:`, e.message);
            }
            logger.info(`${item.symbol}（${userOption.belong}）已有同价挂单 ${samePriceOrder.price}，跳过重复挂单`);
            continue;
        }

        // 旧单价格已过期：先撤单，保证一个币种同时只有一条挂单
        for (const order of sameSymbolOrders) {
            try {
                await adapter.cancelOrder(ctx, {symbol: item.symbol, orderId: order.orderId});
                cancelledOrderIds.push(order.orderId);
                logger.info(`${item.symbol}（${userOption.belong}）撤销旧挂单 ${order.orderId}（${order.price}），改挂 ${item.limitPrice}`);
            } catch (e) {
                logger.warn(`${item.symbol}（${userOption.belong}）撤销旧挂单 ${order.orderId} 失败:`, e.message);
            }
        }
        placeList.push(item);
    }

    // 交易所侧已撤销：本地记录同步关闭（可能属于共用同一账户的其它配置，按 orderId 全量关闭）
    if (cancelledOrderIds.length > 0) {
        try {
            await TradeRecordModel.updateMany(
                {orderId: {$in: cancelledOrderIds}},
                {$set: {status: 'cancelled'}}
            );
        } catch (e) {
            logger.warn('同步已撤销挂单的本地记录失败:', e.message);
        }
    }

    return placeList;
};

/**
 * 撤掉指定币种的未成交入场限价挂单（P0 市价信号要立刻入场时使用）
 *
 * 场景：LS（连续资金流顺势版，P0）是市价入场。若该币种此前挂过其它策略（如 X 币种信号）的
 * 限价单且一直没成交，旧挂单会一直占着这个币种（交易服务按"今日已交易"跳过），
 * 导致 LS 的市价信号进不来，错过入场时机。这里先把未成交挂单撤掉，再市价入场。
 *
 * 保护：已有同币种持仓（限价单已成交/部分成交）时不撤单也不放行市价，避免重复开仓。
 *
 * @param {Object} userOption - 用户交易配置
 * @param {Array<string>} symbols - 需要市价入场的币种
 * @returns {Promise<{cancelled: Array<string>, skipped: Array<string>}>} skipped=不可市价入场（已有持仓）
 */
export const cancelPendingLimitForMarketEntry = async (userOption, symbols) => {
    const result = {cancelled: [], skipped: []};
    if (!Array.isArray(symbols) || symbols.length === 0) return result;

    const exchange = String(userOption.belong || '').toLowerCase();
    const records = await TradeRecordModel.find({
        userId: userOption.userId,
        exchange,
        symbol: {$in: symbols},
        orderType: 'limit',
        status: 'pending',
    }).lean();
    if (records.length === 0) return result;

    const adapter = createAdapter(userOption);
    if (!adapter) return result;

    let ctx = null;
    try {
        const res = await adapter.getOpenOrders();
        ctx = res.ctx;
    } catch (e) {
        // 取不到交易所挂单不阻断市价入场：是否真能开仓交给下单侧 gateTrade 重新校验持仓兜底，
        // 避免取挂单偶发失败把 LS 市价信号永久卡死。
        logger.warn(`${userOption.belong} 获取未成交挂单失败，放行市价入场（下单侧兜底）:`, e.message);
        return result;
    }

    // 已有持仓（限价单已成交或部分成交）：不能撤单后重复市价开仓
    let positionSymbols = new Set();
    try {
        const positions = await getUserPositions(userOption);
        positionSymbols = new Set(
            positions.filter(pos => Number(pos.size) !== 0).map(pos => normalizeSymbol(pos.symbol))
        );
    } catch (e) {
        logger.warn(`${userOption.belong} 获取持仓失败，放行市价入场（下单侧兜底）:`, e.message);
        return result;
    }

    for (const record of records) {
        const symbolKey = normalizeSymbol(record.symbol);
        if (positionSymbols.has(symbolKey)) {
            logger.info(`${record.symbol}（${userOption.belong}）已有持仓，不做市价入场`);
            result.skipped.push(record.symbol);
            continue;
        }
        try {
            await adapter.cancelOrder(ctx, record);
            await TradeRecordModel.updateOne({_id: record._id}, {$set: {status: 'cancelled'}});
            result.cancelled.push(record.symbol);
            logger.info(`${record.symbol}（${userOption.belong}）LS 市价入场前撤销未成交限价挂单 ${record.orderId || ''}`);
        } catch (e) {
            if (isOrderAlreadyGone(e)) {
                // 挂单已不存在：本地 pending 记录是孤儿，关闭自愈，放行市价
                await TradeRecordModel.updateOne({_id: record._id}, {$set: {status: 'cancelled'}});
                logger.info(`${record.symbol}（${userOption.belong}）限价挂单已不存在，关闭记录并放行市价入场`);
                result.cancelled.push(record.symbol);
            } else {
                logger.warn(`${record.symbol}（${userOption.belong}）撤销未成交限价挂单失败，放行市价入场（下单侧兜底）:`, e.message);
            }
        }
    }

    return result;
};

/**
 * 处理单个用户的限价入场单
 * @param {Object} userOption - 用户交易配置
 * @param {Object} recDirections - 今日推荐方向 {SYMBOL: Set<buy|sell>}
 */
const handleUserLimitOrders = async (userOption, recDirections) => {
    const exchange = String(userOption.belong || '').toLowerCase();

    // 只取最近 25 小时内的限价单（24 小时有效期 + 1 小时缓冲）
    const records = await TradeRecordModel.find({
        userId: userOption.userId,
        exchange,
        orderType: 'limit',
        status: 'pending',
        createdAt: {$gte: moment().subtract(LIMIT_ORDER_TTL_MS + 60 * 60 * 1000, 'milliseconds').toDate()}
    }).lean();

    if (records.length === 0) return {filled: 0, cancelled: 0};

    const adapter = createAdapter(userOption);
    if (!adapter) return {filled: 0, cancelled: 0};

    const {orders, ctx} = await adapter.getOpenOrders();
    const openOrderIds = new Set(orders.map(o => String(o.orderId || o.id || o.ordId || o.orderID || '')));

    const positions = await getUserPositions(userOption);
    const positionMap = {};
    for (const pos of positions) {
        positionMap[normalizeSymbol(pos.symbol)] = pos;
    }

    let filled = 0;
    let cancelled = 0;

    for (const record of records) {
        try {
            const symbolKey = normalizeSymbol(record.symbol);
            const currentPosition = positionMap[symbolKey];
            // 只认同方向持仓：反向持仓属于旧仓位（反手流程会先平掉），不能据此判断限价单成交
            const position = currentPosition && currentPosition.direction === record.direction ? currentPosition : null;
            const orderOpen = openOrderIds.has(String(record.orderId));
            const age = Date.now() - new Date(record.createdAt).getTime();

            // 1. 已产生持仓：登记成交并（按需）补挂止盈止损
            if (position && !record.entryFilled) {
                let ok = true;
                // 加仓单沿用原仓位的止盈止损，成交后不重挂（避免按加仓价把原止损整体挪走）
                if (adapter.needsDeferredProtection && !record.isAddPosition) {
                    ok = await adapter.placeProtection(record, position);
                }
                if (ok) {
                    await TradeRecordModel.updateOne({_id: record._id}, {
                        $set: {
                            entryFilled: true,
                            price: String(position.entryPrice || record.price),
                            size: String(position.size || record.size)
                        }
                    });
                    filled++;
                    logger.info(`${record.symbol}（${userOption.belong}）限价单已成交，入场价 ${position.entryPrice}`);
                } else {
                    logger.warn(`${record.symbol}（${userOption.belong}）已成交但补挂止盈止损失败，下轮重试`);
                }
            }

            // 2. 仍在交易所挂着：反向信号 or 超过24小时 -> 撤单
            if (orderOpen) {
                const directions = recDirections[symbolKey];
                const hasOpposite = directions && [...directions].some(d => d && d !== record.direction);
                // 已有持仓（部分成交）时不能把记录关闭，只撤销未成交的剩余挂单
                const statusAfterCancel = position ? 'pending' : 'cancelled';

                if (hasOpposite) {
                    await adapter.cancelOrder(ctx, record);
                    await TradeRecordModel.updateOne({_id: record._id}, {$set: {status: statusAfterCancel}});
                    cancelled++;
                    logger.info(`${record.symbol}（${userOption.belong}）出现反向推荐，已撤销限价挂单`);
                } else if (age >= LIMIT_ORDER_TTL_MS) {
                    await adapter.cancelOrder(ctx, record);
                    await TradeRecordModel.updateOne({_id: record._id}, {$set: {status: statusAfterCancel}});
                    cancelled++;
                    logger.info(`${record.symbol}（${userOption.belong}）限价单挂满24小时未成交，已撤单`);
                }
                continue;
            }

            // 3. 已不在交易所挂单且无持仓：未成交被撤 / 已成交后平仓，关闭记录
            if (!position) {
                await TradeRecordModel.updateOne({_id: record._id}, {$set: {status: 'cancelled'}});
                cancelled++;
            }
        } catch (e) {
            logger.error(`${record.symbol}（${userOption.belong}）限价单处理失败:`, e.message);
        }
    }

    return {filled, cancelled};
};

/**
 * 执行一轮限价入场单检查（定时任务入口）
 */
let isRunning = false;

export const handleLimitEntryOrders = async () => {
    // 上一轮未结束时跳过，避免重复撤单/重复补挂
    if (isRunning) return {success: true, message: '上一轮仍在执行'};
    isRunning = true;
    try {
        const activeUsers = await UserTradeOptionsModel.find({
            isActive: true,
            isDelete: false
        }).lean();

        if (activeUsers.length === 0) return {success: true, message: '无活跃用户'};

        // 今日推荐方向（用于识别反向信号）
        const todayRecs = await OverallRecModel.find({
            createdAt: {$gte: moment().startOf('day').toDate()}
        }).lean();

        const recDirections = {};
        for (const rec of todayRecs) {
            const key = normalizeSymbol(rec.symbol);
            if (!recDirections[key]) recDirections[key] = new Set();
            recDirections[key].add(rec.direction);
        }

        let totalFilled = 0;
        let totalCancelled = 0;
        for (const userOption of activeUsers) {
            try {
                const result = await handleUserLimitOrders(userOption, recDirections);
                totalFilled += result.filled || 0;
                totalCancelled += result.cancelled || 0;
            } catch (e) {
                logger.error(`用户 ${userOption.userId}（${userOption.belong}）限价单检查失败:`, e.message);
            }
        }

        if (totalFilled > 0 || totalCancelled > 0) {
            logger.info(`本轮完成：成交 ${totalFilled} 单，撤单 ${totalCancelled} 单`);
        }
        return {success: true, totalFilled, totalCancelled};
    } catch (error) {
        logger.error('限价入场单检查失败:', error.message);
        return {success: false, message: error.message};
    } finally {
        isRunning = false;
    }
};

/**
 * 启动限价入场单管理器
 */
export const startLimitEntryManager = () => {
    logger.info(`启动限价入场单管理器，间隔: ${CHECK_INTERVAL / 1000} 秒`);

    // 启动后延迟 30 秒执行一次，避免与其它启动任务争抢交易所接口
    setTimeout(handleLimitEntryOrders, 30 * 1000);
    setInterval(handleLimitEntryOrders, CHECK_INTERVAL);
};

/**
 * 手动触发（便于排查）
 */
export const triggerLimitEntryManager = async (req, res) => {
    try {
        const result = await handleLimitEntryOrders();
        return res.status(200).json(result);
    } catch (error) {
        return res.status(500).json({success: false, message: error.message});
    }
};
