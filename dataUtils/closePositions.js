import {decrypt} from "./utils";
import {saveUserBalance} from "./saveUserBalance";
import {TradeRecordModel} from "buydip_scheme/scheme/tradeRecord";
import {isEmpty} from "lodash";
import {getUserPositions} from "./apiTrade";

// Gate API
const GateApi = require('gate-api');
const TRADE_API_URL = process.env.TRADE_API_URL;
const TRADE_TEST_API_URL = process.env.TRADE_TEST_API_URL;

// Binance API
const BinanceFuturesTrade = require('./BinanceFutures/BinanceFuturesTrade');

// OKX API
const OKXFuturesTrade = require('./OKXFutures/OKXFuturesTrade');

// Bitget API
const BitgetFuturesTrade = require('./BitgetFutures/BitgetFuturesTrade');

// Bitget Leader API
const BitgetLeaderTrade = require('./BitgetFutures/BitgetLeaderTrade');

// Bybit API
const BybitFuturesTrade = require('./BybitFutures/BybitFuturesTrade');

// 网络请求重试函数
const retryRequest = async (fn, retries = 3, delay = 2000) => {
    for (let i = 0; i < retries; i++) {
        try {
            return await fn();
        } catch (error) {
            console.error(`请求失败，第${i + 1}次尝试:`, error.message);
            if (i === retries - 1) {
                // 最后一次尝试失败，抛出错误
                throw error;
            }
            // 等待一段时间再重试
            await new Promise(resolve => setTimeout(resolve, delay));
        }
    }
};

/**
 * 为指定用户执行平仓操作
 * @param {Object} params - 参数对象
 * @param {Array} params.tradeData - 交易数据（可选，不提供时自动获取所有持仓）
 * @param {Object} params.userOptions - 用户交易配置
 * @returns {Promise<void>}
 */
export const executeClosePositions = async ({tradeData, userOptions}) => {
    try {
        const {belong} = userOptions;
        
        switch (belong) {
            case 'Gate':
                await executeGateClosePositions({tradeData, userOptions});
                break;
            case 'Binance':
                await executeBinanceClosePositions({tradeData, userOptions});
                break;
            case 'OKX':
                await executeOKXClosePositions({tradeData, userOptions});
                break;
            case 'Bitget':
                await executeBitgetClosePositions({tradeData, userOptions});
                break;
            case 'Bitget_Leader':
                await executeBitgetLeaderClosePositions({tradeData, userOptions});
                break;
            case 'Bybit':
                await executeBybitClosePositions({tradeData, userOptions});
                break;
            default:
                console.log(`不支持的交易所类型: ${belong}`);
                break;
        }
    } catch (error) {
        console.error('执行平仓操作失败:', error.message);
        throw error;
    }
};

/**
 * 为Gate交易所执行平仓操作
 * @param {Object} params - 参数对象
 * @param {Array} params.tradeData - 交易数据（可选，不提供时自动获取所有持仓）
 * @param {Object} params.userOptions - 用户交易配置
 * @returns {Promise<void>}
 */
export const executeGateClosePositions = async ({tradeData, userOptions}) => {
    try {
        console.log(`为用户 ${userOptions.userId} 在Gate交易所执行平仓操作`);
        
        // 初始化 API 客户端（每次新建，避免多配置/多任务并发时互相覆盖密钥与环境）
        const {apiKey, apiSecret, isTestOption} = userOptions;
        const gateClient = new GateApi.ApiClient();
        gateClient.setApiKeySecret(decrypt(apiKey), decrypt(apiSecret));
        gateClient.basePath = isTestOption ? TRADE_TEST_API_URL : TRADE_API_URL;
        
        // 初始化期货 API 接口
        const futuresApi = new GateApi.FuturesApi(gateClient);
        const settle = "usdt";
        
        // 获取账户余额
        const futureAccount = await retryRequest(() => futuresApi.listFuturesAccounts(settle));
        await saveUserBalance(userOptions.userId, futureAccount.body, userOptions.belong);
        
        let symbolsToClose = [];
        
        if (tradeData && tradeData.length > 0) {
            // 使用提供的交易数据
            symbolsToClose = tradeData.map(item => item.symbol);
        } else {
            // 使用 getUserPositions 获取所有持仓
            console.log(`自动获取Gate交易所的所有持仓`);
            const userPositions = await getUserPositions(userOptions);
            if (userPositions && userPositions.length > 0) {
                symbolsToClose = userPositions.map(position => position.symbol);
            }
            console.log(`找到 ${symbolsToClose.length} 个持仓`);
        }
        
        // 遍历处理每个交易对
        for (const symbol of symbolsToClose) {
            try {
                console.log(`执行平仓操作: ${symbol}`);
                
                // 获取当前持仓
                let position = null;
                try {
                    position = await retryRequest(() => futuresApi.getPosition(settle, `${symbol}_USDT`));
                } catch (e) {
                    console.log(`没有 ${symbol} 的仓位`, e);
                    continue;
                }
                
                // 如果有持仓，执行平仓操作
                if (position && position.body.size !== 0) {
                    console.log(`执行平仓操作: ${symbol}, 持仓大小: ${position.body.size}`);
                    
                    // 调整杠杆（确保平仓时杠杆正确）
                    await retryRequest(() => futuresApi.updatePositionLeverage(settle, `${symbol}_USDT`, position.body.leverage, {}));
                    await new Promise(resolve => setTimeout(resolve, 100));
                    
                    // 下市价平仓单
                    const closeOrder = await retryRequest(() => futuresApi.createFuturesOrder(settle, {
                        contract: `${symbol}_USDT`,
                        size: position.body.size < 0 ? Math.abs(position.body.size) : -position.body.size,
                        price: 0,
                        tif: "ioc",
                    }, {}));
                    await new Promise(resolve => setTimeout(resolve, 300));
                    console.log(`平仓操作完成: ${symbol}`, closeOrder.body);
                
                }
            } catch (e) {
                console.error(`执行 ${symbol} 平仓操作失败:`, e.message);
                // 继续处理下一个交易对
                continue;
            }
        }
        
        console.log(`为用户 ${userOptions.userId} 在Gate交易所的平仓操作执行完成`);
    } catch (error) {
        console.error(`为用户 ${userOptions.userId} 在Gate交易所执行平仓操作失败:`, error.message);
        throw error;
    }
};

/**
 * 为Binance交易所执行平仓操作
 * @param {Object} params - 参数对象
 * @param {Array} params.tradeData - 交易数据（可选，不提供时自动获取所有持仓）
 * @param {Object} params.userOptions - 用户交易配置
 * @returns {Promise<void>}
 */
export const executeBinanceClosePositions = async ({tradeData, userOptions}) => {
    try {
        console.log(`为用户 ${userOptions.userId} 在Binance交易所执行平仓操作`);
        
        // 初始化 Binance 客户端
        const {apiKey, apiSecret, isTestOption} = userOptions;
        const trader = new BinanceFuturesTrade(decrypt(apiKey), decrypt(apiSecret), isTestOption);
        
        // 获取账户信息
        const accountInfo = await retryRequest(() => trader.checkUserAccount());
        const accountFunds = {
            total: accountInfo.totalWalletBalance,
            unrealisedPnl: accountInfo.totalUnrealizedProfit,
            available: accountInfo.availableBalance
        };
        await saveUserBalance(userOptions.userId, accountFunds, userOptions.belong);
        
        let symbolsToClose = [];
        
        if (tradeData && tradeData.length > 0) {
            // 使用提供的交易数据
            symbolsToClose = tradeData.map(item => item.symbol);
        } else {
            // 使用 getUserPositions 获取所有持仓
            console.log(`自动获取Binance交易所的所有持仓`);
            const userPositions = await getUserPositions(userOptions);
            if (userPositions && userPositions.length > 0) {
                symbolsToClose = userPositions.map(position => position.symbol);
            }
            console.log(`找到 ${symbolsToClose.length} 个持仓`);
        }
        
        // 遍历处理每个交易对
        for (const symbol of symbolsToClose) {
            try {
                console.log(`执行平仓操作: ${symbol}`);
                
                // 执行平仓操作
                const result = await retryRequest(() => trader.closePosition(`${symbol}USDT`));
                console.log(`平仓结果: ${symbol}`, result);
                
             
            } catch (e) {
                console.error(`执行 ${symbol} 平仓操作失败:`, e.message);
                // 继续处理下一个交易对
                continue;
            }
        }
        
        console.log(`为用户 ${userOptions.userId} 在Binance交易所的平仓操作执行完成`);
    } catch (error) {
        console.error(`为用户 ${userOptions.userId} 在Binance交易所执行平仓操作失败:`, error.message);
        throw error;
    }
};

/**
 * 为OKX交易所执行平仓操作
 * @param {Object} params - 参数对象
 * @param {Array} params.tradeData - 交易数据（可选，不提供时自动获取所有持仓）
 * @param {Object} params.userOptions - 用户交易配置
 * @returns {Promise<void>}
 */
export const executeOKXClosePositions = async ({tradeData, userOptions}) => {
    try {
        console.log(`为用户 ${userOptions.userId} 在OKX交易所执行平仓操作`);
        
        // 初始化 OKX 客户端
        const {apiKey, apiSecret, passphrase, isTestOption} = userOptions;
        const trader = new OKXFuturesTrade({
            apiKey: decrypt(apiKey),
            secretKey: decrypt(apiSecret),
            passphrase: passphrase,
            isSimulated: isTestOption
        });
        
        // 获取账户信息
        const accountInfo = await retryRequest(() => trader.getAccountInfo());
        const accountFunds = {
            total: accountInfo.balance.total,
            unrealisedPnl: accountInfo.balance.unrealisedPnl,
            available: accountInfo.balance.available
        };
        await saveUserBalance(userOptions.userId, accountFunds, userOptions.belong);
        
        let symbolsToClose = [];
        
        if (tradeData && tradeData.length > 0) {
            // 使用提供的交易数据
            symbolsToClose = tradeData.map(item => item.symbol);
        } else {
            // 使用 getUserPositions 获取所有持仓
            console.log(`自动获取OKX交易所的所有持仓`);
            const userPositions = await getUserPositions(userOptions);
            if (userPositions && userPositions.length > 0) {
                symbolsToClose = userPositions.map(position => position.symbol);
            }
            console.log(`找到 ${symbolsToClose.length} 个持仓`);
        }
        
        // 遍历处理每个交易对
        for (const symbol of symbolsToClose) {
            try {
                console.log(`执行平仓操作: ${symbol}`);
                
                // 执行平仓操作
                const result = await retryRequest(() => trader.closePositionAPI(`${symbol}-USDT-SWAP`));
                console.log(`平仓结果: ${symbol}`, result);
                
             
            } catch (e) {
                console.error(`执行 ${symbol} 平仓操作失败:`, e.message);
                // 继续处理下一个交易对
                continue;
            }
        }
        
        console.log(`为用户 ${userOptions.userId} 在OKX交易所的平仓操作执行完成`);
    } catch (error) {
        console.error(`为用户 ${userOptions.userId} 在OKX交易所执行平仓操作失败:`, error.message);
        throw error;
    }
};

/**
 * 为Bitget交易所执行平仓操作
 * @param {Object} params - 参数对象
 * @param {Array} params.tradeData - 交易数据（可选，不提供时自动获取所有持仓）
 * @param {Object} params.userOptions - 用户交易配置
 * @returns {Promise<void>}
 */
export const executeBitgetClosePositions = async ({tradeData, userOptions}) => {
    try {
        console.log(`为用户 ${userOptions.userId} 在Bitget交易所执行平仓操作`);
        
        // 初始化 Bitget 客户端
        const {apiKey, apiSecret, passphrase, isTestOption} = userOptions;
        const trader = new BitgetFuturesTrade({
            apiKey: decrypt(apiKey),
            secretKey: decrypt(apiSecret),
            passphrase: passphrase,
            isSimulated: isTestOption
        });
        
        // 获取账户信息
        const accountInfo = await retryRequest(() => trader.getAccountInfo());
        const accountFunds = {
            total: accountInfo.balance.total,
            unrealisedPnl: accountInfo.balance.unrealisedPnl,
            available: accountInfo.balance.available
        };
        await saveUserBalance(userOptions.userId, accountFunds, userOptions.belong);
        
        let symbolsToClose = [];
        
        if (tradeData && tradeData.length > 0) {
            // 使用提供的交易数据
            symbolsToClose = tradeData.map(item => item.symbol);
        } else {
            // 使用 getUserPositions 获取所有持仓
            console.log(`自动获取Bitget交易所的所有持仓`);
            const userPositions = await getUserPositions(userOptions);
            if (userPositions && userPositions.length > 0) {
                symbolsToClose = userPositions.map(position => position.symbol);
            }
            console.log(`找到 ${symbolsToClose.length} 个持仓`);
        }
        
        // 遍历处理每个交易对
        for (const symbol of symbolsToClose) {
            try {
                console.log(`执行平仓操作: ${symbol}`);
                
                // 获取当前持仓
                const position = await retryRequest(() => trader.getCurrentPosition(symbol));
                
                // 如果有持仓，执行平仓操作
                if (position && position.total !== 0) {
                    console.log(`执行平仓操作: ${symbol}, 持仓大小: ${position.total}, 方向: ${position.holdSide}`);
                    
                    // 执行平仓操作（使用Bitget专用平仓接口）
                    const result = await retryRequest(() => trader.closePositionsAPI({
                        symbol: symbol,
                        holdSide: position.holdSide,
                        productType: 'USDT-FUTURES'
                    }));
                    console.log(`平仓结果: ${symbol}`, result);

                    await new Promise(resolve => setTimeout(resolve, 300));
                }
            } catch (e) {
                console.error(`执行 ${symbol} 平仓操作失败:`, e.message);
                // 继续处理下一个交易对
                continue;
            }
        }
        
        console.log(`为用户 ${userOptions.userId} 在Bitget交易所的平仓操作执行完成`);
    } catch (error) {
        console.error(`为用户 ${userOptions.userId} 在Bitget交易所执行平仓操作失败:`, error.message);
        throw error;
    }
};

/**
 * 为Bitget带单交易所执行平仓操作
 * @param {Object} params - 参数对象
 * @param {Array} params.tradeData - 交易数据（可选，不提供时自动获取所有持仓）
 * @param {Object} params.userOptions - 用户交易配置
 * @returns {Promise<void>}
 */
export const executeBitgetLeaderClosePositions = async ({tradeData, userOptions}) => {
    try {
        console.log(`为用户 ${userOptions.userId} 在Bitget带单交易所执行平仓操作`);

        // 初始化 Bitget 带单客户端（使用 BitgetLeaderTrade）
        const {apiKey, apiSecret, passphrase, isTestOption} = userOptions;
        const trader = new BitgetLeaderTrade({
            apiKey: decrypt(apiKey),
            secretKey: decrypt(apiSecret),
            passphrase: passphrase,
            isSimulated: isTestOption
        });

        // 获取账户信息（使用 BitgetLeaderTrade 的 getAccountInfo 方法）
        let accountInfo = null;
        try {
            accountInfo = await retryRequest(() => trader.client.getAccountAssets(), 3, 3000);
            const accountFunds = {
                total: accountInfo?.accountEquity ?? accountInfo?.usdtEquity ?? accountInfo?.effEquity ?? '0',
                unrealisedPnl: accountInfo?.unrealisedPnl ?? accountInfo?.usdtUnrealisedPnl ?? accountInfo?.btcUnrealizedPnl ?? '0',
                available: accountInfo?.available ?? accountInfo?.assets?.find(asset => asset.coin === 'USDT')?.available ?? '0'
            };
            await saveUserBalance(userOptions.userId, accountFunds, userOptions.belong);
        } catch (e) {
            console.log('获取账户信息失败，继续执行平仓操作:', e.message);
        }

        let symbolsToClose = [];

        if (tradeData && tradeData.length > 0) {
            // 使用提供的交易数据
            symbolsToClose = tradeData.map(item => item.symbol);
        } else {
            // 自动获取所有持仓（使用封装好的方法）
            console.log(`自动获取Bitget带单交易所的所有持仓`);
            try {
                // 使用封装好的 getCurrentPosition 方法获取持仓
                const positionsResp = await retryRequest(() => trader.client.getCurrentPosition(), 3, 3000);
                
                if (positionsResp && positionsResp.data && positionsResp.data.list) {
                    const positions = positionsResp.data.list;
                    // 过滤有持仓的交易对
                    const positionsWithBalance = positions.filter(pos => parseFloat(pos.total) > 0);
                    symbolsToClose = positionsWithBalance.map(pos => pos.symbol.replace('USDT', ''));
                }
                console.log(`找到 ${symbolsToClose.length} 个持仓`);
            } catch (e) {
                console.log('获取持仓失败，使用空列表:', e.message);
                symbolsToClose = [];
            }
        }

        // 遍历处理每个交易对
        for (const symbol of symbolsToClose) {
            try {
                console.log(`执行平仓操作: ${symbol}`);

                // 使用封装好的 getCurrentPosition 方法获取当前持仓
                const positionsResp = await retryRequest(() => trader.client.getCurrentPosition(symbol), 3, 3000);

                // 如果有持仓，执行平仓操作
                if (positionsResp && positionsResp.data && positionsResp.data.list && positionsResp.data.list.length > 0) {
                    for (const pos of positionsResp.data.list) {
                        if (parseFloat(pos.total) > 0) {
                            console.log(`执行平仓操作: ${symbol}, 持仓大小: ${pos.total}, 方向: ${pos.posSide}`);

                            // 使用封装好的 closePositions 方法执行平仓
                            const result = await retryRequest(() => trader.client.closePositions({
                                symbol,
                                posSide: pos.posSide
                            }), 3, 3000);
                            console.log(`平仓结果: ${symbol}`, result);

                            await new Promise(resolve => setTimeout(resolve, 300));
                        }
                    }
                }
            } catch (e) {
                console.error(`执行 ${symbol} 平仓操作失败:`, e.message);
                // 继续处理下一个交易对
                continue;
            }
        }

        console.log(`为用户 ${userOptions.userId} 在Bitget带单交易所的平仓操作执行完成`);
    } catch (error) {
        console.error(`为用户 ${userOptions.userId} 在Bitget带单交易所执行平仓操作失败:`, error.message);
        throw error;
    }
};

/**
 * 为Bybit交易所执行平仓操作
 * @param {Object} params - 参数对象
 * @param {Array} params.tradeData - 交易数据（可选，不提供时自动获取所有持仓）
 * @param {Object} params.userOptions - 用户交易配置
 * @returns {Promise<void>}
 */
export const executeBybitClosePositions = async ({tradeData, userOptions}) => {
    try {
        console.log(`为用户 ${userOptions.userId} 在Bybit交易所执行平仓操作`);

        // 初始化 Bybit 客户端
        const {apiKey, apiSecret, isTestOption} = userOptions;
        const trader = new BybitFuturesTrade({
            apiKey: decrypt(apiKey),
            secretKey: decrypt(apiSecret),
            isTestnet: isTestOption
        });

        // 获取账户信息
        const accountInfo = await retryRequest(() => trader.getAccountInfo());
        const accountFunds = {
            total: accountInfo.balance?.total?.toString() || '0',
            unrealisedPnl: accountInfo.balance?.unrealisedPnl?.toString() || '0',
            available: accountInfo.balance?.available?.toString() || '0'
        };
        await saveUserBalance(userOptions.userId, accountFunds, userOptions.belong);

        let symbolsToClose = [];

        if (tradeData && tradeData.length > 0) {
            // 使用提供的交易数据
            symbolsToClose = tradeData.map(item => item.symbol);
        } else {
            // 使用 getUserPositions 获取所有持仓
            console.log(`自动获取Bybit交易所的所有持仓`);
            const userPositions = await getUserPositions(userOptions);
            if (userPositions && userPositions.length > 0) {
                symbolsToClose = userPositions.map(position => position.symbol);
            }
            console.log(`找到 ${symbolsToClose.length} 个持仓`);
        }

        // 遍历处理每个交易对
        for (const symbol of symbolsToClose) {
            try {
                console.log(`执行平仓操作: ${symbol}`);

                // 执行平仓操作
                const result = await retryRequest(() => trader.closePosition(`${symbol}USDT`));
                console.log(`平仓结果: ${symbol}`, result);

                await new Promise(resolve => setTimeout(resolve, 300));
            } catch (e) {
                console.error(`执行 ${symbol} 平仓操作失败:`, e.message);
                // 继续处理下一个交易对
                continue;
            }
        }

        console.log(`为用户 ${userOptions.userId} 在Bybit交易所的平仓操作执行完成`);
    } catch (error) {
        console.error(`为用户 ${userOptions.userId} 在Bybit交易所执行平仓操作失败:`, error.message);
        throw error;
    }
};
/**
 * 按数量减仓（SD 分批止盈用）
 *
 * 与 executeClosePositions 走同一套交易所客户端和重试逻辑，区别只是
 * 全平用 closePosition()，这里用"指定数量的市价 reduceOnly 单"。
 *
 * @param {Object} p
 * @param {Object} p.userOptions - userTradeOptions 记录
 * @param {string} p.symbol
 * @param {string} p.direction - buy/sell（持仓方向）
 * @param {number} p.qty - 要平掉的数量（正数）
 * @returns {Promise<{orderId:string, fillPrice:number, qty:number}>}
 */
export const executeReducePosition = async ({userOptions, symbol, direction, qty}) => {
    const {belong} = userOptions;
    const reduceQty = Number(qty);
    if (!(reduceQty > 0)) throw new Error(`减仓数量无效: ${qty}`);
    // 平仓方向与持仓相反
    const closeSide = direction === "buy" ? "sell" : "buy";

    switch (belong) {
        case "Binance": {
            const {apiKey, apiSecret, isTestOption} = userOptions;
            const trader = new BinanceFuturesTrade(decrypt(apiKey), decrypt(apiSecret), isTestOption);
            const res = await retryRequest(() =>
                trader.client.placeMarketOrder(`${symbol}USDT`, closeSide.toUpperCase(), reduceQty, true));
            return {
                orderId: String(res?.orderId || ""),
                fillPrice: Number(res?.avgPrice) || 0,
                qty: Number(res?.executedQty) || reduceQty,
            };
        }
        case "OKX": {
            const {apiKey, apiSecret, passphrase, isTestOption} = userOptions;
            const trader = new OKXFuturesTrade(decrypt(apiKey), decrypt(apiSecret), decrypt(passphrase), isTestOption);
            const instId = `${String(symbol).toUpperCase()}-USDT-SWAP`;

            // ⚠️ OKX 的 sz 单位是「张」，且双向持仓必须传 posSide。
            // 照 closePosition() 的做法：从实际持仓读 pos / posSide，再按比例折算张数。
            const positions = await retryRequest(() => trader.client.getPositions(instId));
            const position = (positions || []).find(p => p.instId === instId && Number(p.pos) !== 0);
            if (!position) throw new Error(`OKX 无 ${instId} 持仓`);

            const heldContracts = Math.abs(Number(position.pos));   // 持仓张数
            const contracts = Math.min(reduceQty, heldContracts);   // 本次要平多少张
            const row = await retryRequest(() => trader.client.placeOrder({
                instId,
                tdMode: position.mgnMode || "cross",
                side: closeSide,
                ordType: "market",
                sz: String(contracts),
                posSide: position.posSide || "net",
                reduceOnly: true,
            }));
            const order = row?.data?.[0] || row?.[0] || {};
            return {
                orderId: String(order.ordId || ""),
                fillPrice: Number(order.avgPx) || 0,
                qty: Number(order.accFillSz) || contracts,
            };
        }
        case "Bybit": {
            const {apiKey, apiSecret, isTestOption} = userOptions;
            const trader = new BybitFuturesTrade(decrypt(apiKey), decrypt(apiSecret), isTestOption);
            const bybitSymbol = `${String(symbol).toUpperCase()}USDT`;

            // Bybit V5：qty 单位是 base coin（与 SD 的币数量口径一致）；
            // 双向持仓(hedge)必须传 positionIdx：1=Buy 侧 2=Sell 侧，单向模式传 0。
            let positionIdx = 0;
            try {
                const posList = await retryRequest(() => trader.client.getPositions(bybitSymbol));
                const list = Array.isArray(posList) ? posList : (posList?.result?.list || []);
                const held = list.find(p => Number(p.size) > 0);
                if (held && held.positionIdx !== undefined && held.positionIdx !== null) {
                    positionIdx = Number(held.positionIdx);
                }
            } catch (e) {
                // 查不到持仓就按单向模式处理，交易所会给出明确报错
            }

            const row = await retryRequest(() => trader.client.placeOrder({
                symbol: bybitSymbol,
                side: closeSide === "buy" ? "Buy" : "Sell",
                orderType: "Market",
                qty: reduceQty,
                reduceOnly: true,
                positionIdx,
            }));
            const order = row?.result || row || {};
            return {
                orderId: String(order.orderId || ""),
                fillPrice: Number(order.avgPrice) || 0,
                qty: Number(order.cumExecQty) || reduceQty,
            };
        }
        case "Gate": {
            // Gate 用 gate-api SDK，SD 适配器里已实现过按数量减仓，这里转调
            const {createSDAdapter} = await import("./shortTermSD/exchange");
            const adapter = createSDAdapter({
                belong,
                apiKey: userOptions.apiKey,
                apiSecret: userOptions.apiSecret,
                isTestnet: !!userOptions.isTestOption,
            });
            const res = await adapter.reducePosition(symbol, direction, reduceQty);
            return {
                orderId: String(res?.orderId || ""),
                fillPrice: Number(res?.fillPrice) || 0,
                qty: Number(res?.qty) || reduceQty,
            };
        }
        default:
            throw new Error(`按数量减仓暂不支持 ${belong}`);
    }
};
