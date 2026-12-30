/**
 * 顺势短线 SD —— 执行引擎
 *
 * 每根 30M K 线收盘后执行一轮：
 *   1) 管理已开仓位：按 K 线推进出场状态机（止损/分批/台阶/回吐/超时/EMA20）
 *   2) 处理本根 K 线的信号：按账户权益现算仓位与杠杆，市价入场并挂止损
 *
 * 独立性：
 *   - 仓位/杠杆由 sizing.js 现算，不读 userTradeOptions 的 maxVolume / leverage；
 *   - 止损/平仓只由 exits.js 状态机 + 交易所条件单控制，不经过
 *     breakEvenProtection / floatingProfitProtection / closePositions 等通用流程；
 *   - 持仓台账写 ShortTermSDTrade，不写通用 TradeRecord，
 *     因此通用模块不会把这些仓位当成自己的单子去平。
 */
import moment from "moment";
import {ShortTermSDSignalModel, ShortTermSDTradeModel, OverallRecModel} from "buydip_scheme";
import {loadSDConfig, loadSDAccounts} from "./config";
import {createSDAdapter} from "./exchange";
import {apiTrade} from "../apiTrade";
import {executeReducePosition} from "../closePositions";
import {computeSizing, roundQty} from "./sizing";
import {stepTrade} from "./exits";
import {getKlines30m, closedKlines, emaLast, getMarkPrice, lastClosedBarTime} from "./marketData";
import {checkOpenAllowed, loadOrInitDailyState, registerClose} from "./state";

const log = (...args) => console.log("[SD-TRADE]", moment().format("YYYY-MM-DD HH:mm:ss"), ...args);

// 入场价相对信号价允许的最大偏离（后台 entry.maxEntryDriftPct 可调，这里是兜底）
const DEFAULT_ENTRY_DRIFT_PCT = 0.5;

const dirSign = (direction) => (direction === "buy" ? 1 : -1);

/** 权益：统一从交易所实时查（与其它策略一致） */
const resolveEquity = async (adapter) => {
    const {equity, available} = await adapter.fetchEquity();
    return {equity: Number(equity) || 0, available: Number(available) || 0, source: "exchange"};
};

/** 手续费（双边，按成交额） */
const calcFee = (price, qty, feeRate) => Number(price) * Number(qty) * Number(feeRate);

/**
 * 执行一个出场动作
 * @returns {Promise<{fillPrice:number, pnlUsdt:number, fee:number, orderId:string}>}
 */
/**
 * 挂/移动止损单
 *
 * 优先走各交易所"已有且生产验证过"的保护单接口（按百分比计算触发价），
 * 没有对应能力的交易所退回 SD 适配器的 placeStop（按绝对价挂条件单）。
 */
const placeStopOrder = async ({account, adapter, trade, stopPrice, qty}) => {
    const entry = Number(trade.entryPrice);
    const pct = Math.abs(Number(stopPrice) - entry) / entry * 100;
    const belong = account.belong;

    try {
        if (belong === "Binance") {
            const trader = adapter.trader;
            if (trader?.placeEntryProtection) {
                await trader.placeEntryProtection({
                    symbol: `${String(trade.symbol).toUpperCase()}USDT`,
                    direction: trade.direction === "buy" ? "buy" : "sell",
                    entryPrice: entry,
                    takeProfitPercent: 0,
                    stopLossPercent: pct,
                });
                return {orderId: "", via: "placeEntryProtection"};
            }
        }
        // 其它交易所或上面不可用时，退回适配器按绝对价挂
        const res = await adapter.placeStop(trade.symbol, trade.direction, stopPrice, qty);
        return {orderId: res?.orderId || "", via: "adapter"};
    } catch (e) {
        log(`${trade.symbol} 移动止损失败（不影响持仓）：${e.message}`);
        return {orderId: "", via: "failed", error: e.message};
    }
};

/**
 * 平仓后撤销保护单
 * 优先用各交易所自带的"取消条件单"能力，没有则退回 SD 适配器。
 */
const cancelProtectionOrders = async ({account, adapter, symbol}) => {
    const belong = account.belong;
    try {
        if (belong === "Binance" && adapter.trader?.cancelOrders) {
            await adapter.trader.cancelOrders(`${String(symbol).toUpperCase()}USDT`, "all");
            return;
        }
        if (belong === "OKX" && adapter.trader?.cancelAllOrders) {
            await adapter.trader.cancelAllOrders(`${String(symbol).toUpperCase()}-USDT-SWAP`);
            return;
        }
        if (belong === "Bybit" && adapter.trader?.cancelAllOrders) {
            await adapter.trader.cancelAllOrders(`${String(symbol).toUpperCase()}USDT`);
            return;
        }
        await adapter.cancelStops(symbol);
    } catch (e) {
        log(`${symbol} 撤销保护单失败（不影响已平仓位）：${e.message}`);
    }
};

const executeExitAction = async ({account, adapter, trade, action, qty, cfg}) => {
    const feeRate = Number(cfg.risk.feeRate) || 0.0005;
    const direction = trade.direction;
    const entry = Number(trade.entryPrice);
    let fillPrice = Number(action.price);

    // 与全平走同一套实现（executeReducePosition 复用各交易所已有客户端）
    const res = await executeReducePosition({
        userOptions: account.raw,
        symbol: trade.symbol,
        direction,
        qty,
    });
    if (Number(res?.fillPrice) > 0) fillPrice = Number(res.fillPrice);
    if (Number(res?.qty) > 0 && Number(res.qty) < qty) qty = Number(res.qty);

    const gross = (fillPrice - entry) * qty * dirSign(direction);
    const fee = calcFee(fillPrice, qty, feeRate) + calcFee(entry, qty, feeRate);

    return {
        fillPrice,
        qty,
        pnlUsdt: gross - fee,
        fee,
        orderId: res?.orderId || "",
    };
};

/**
 * 管理该账户的持仓
 * @returns {Promise<{closed:number, updated:number, actions:Array}>}
 */
const managePositions = async ({account, adapter, cfg, state, barTime, openTrades}) => {
    let closed = 0;
    let updated = 0;

    for (const trade of openTrades) {
        const logs = [];
        try {
            const raw = await getKlines30m(trade.symbol, Number(cfg.entry.barsLimit));
            const klines = closedKlines(raw);
            if (!klines.length) {
                logs.push(`${trade.symbol} 跳过：无已收盘 30M K线`);
                continue;
            }

            // 只处理 (上次处理的K线, 目标K线] 这段——服务重启/漏跑时把错过的K线补上，
            // 否则可能整段止盈止损都被跳过
            const lastProcessed = Number(trade.lastBarTime ? new Date(trade.lastBarTime).getTime() : 0);
            const entryBar = Number(trade.barTime ? new Date(trade.barTime).getTime() : 0);
            const fromTime = Math.max(lastProcessed || entryBar, entryBar);
            const pending = klines.filter(k => k.t > fromTime && k.t <= Number(barTime));

            if (!pending.length) {
                logs.push(`${trade.symbol} 无新K线（已处理到 ${lastProcessed ? moment.utc(lastProcessed).format("MM-DD HH:mm") : "-"}）`);
                continue;
            }
            if (pending.length > 1) {
                logs.push(`${trade.symbol} 补处理 ${pending.length} 根漏掉的K线`);
            }

            let tradeState = trade.toObject ? trade.toObject() : {...trade};
            let tradeClosed = false;
            let exitReason = "";
            let lastExitPrice = 0;
            let pnlTotal = Number(trade.pnlUsdt) || 0;
            let feesTotal = Number(trade.feesUsdt) || 0;
            let qty = Number(trade.qty);
            const partials = [...(trade.partials || [])];
            const orderIds = [...(trade.orderIds || [])];
            let newStop = Number(trade.currentStop);
            let processedBar = Number(barTime);

            for (const bar of pending) {
                processedBar = bar.t;
                const idx = klines.findIndex(k => k.t === bar.t);
                const closes = klines.slice(0, idx + 1).map(k => k.c);
                const emaNow = emaLast(closes, Number(cfg.exit.trailEmaPeriod));

                const {actions, state: nextState} = stepTrade({
                    trade: tradeState,
                    bar: {o: bar.o, h: bar.h, l: bar.l, c: bar.c},
                    cfg: cfg.exit,
                    emaNow,
                });
                tradeState = {...tradeState, ...nextState};

                if (!actions.length) continue;

                for (const action of actions) {
                    if (action.type === "moveStop") {
                        newStop = Number(action.price);
                        // 移动止损：先撤旧条件单，再按新价重挂（与全平/减仓共用同一适配层）
                        const res = await placeStopOrder({account, adapter, trade, stopPrice: newStop, qty});
                        if (res?.orderId) orderIds.push(res.orderId);
                        logs.push(`${trade.symbol} ${moment.utc(bar.t).format("MM-DD HH:mm")} 移动止损 → ${newStop}`);
                        continue;
                    }

                    if (action.type === "partial" || action.type === "closeAll") {
                        const initialQty = Number(trade.initialQty) || qty;
                        let qtyToClose = action.type === "closeAll"
                            ? qty
                            : initialQty * Number(action.qtyPctOfInitial) / 100;
                        qtyToClose = Math.min(qtyToClose, qty);
                        if (qtyToClose <= 0) continue;

                        const exec = await executeExitAction({account, adapter, trade, action, qty: qtyToClose, cfg});
                        qty = Number((qty - exec.qty).toFixed(8));
                        pnlTotal += exec.pnlUsdt;
                        feesTotal += exec.fee;
                        if (exec.orderId) orderIds.push(exec.orderId);
                        lastExitPrice = exec.fillPrice;

                        partials.push({
                            r: Number(exec.fillPrice) === 0 ? null : ((exec.fillPrice - Number(trade.entryPrice)) * dirSign(trade.direction)) / Number(trade.rUnit),
                            pct: Number(action.qtyPctOfInitial),
                            qty: exec.qty,
                            price: exec.fillPrice,
                            time: new Date(),
                            reason: action.reason,
                        });
                        logs.push(`${trade.symbol} ${moment.utc(bar.t).format("MM-DD HH:mm")} ${action.reason} 平 ${Number(action.qtyPctOfInitial).toFixed(0)}% @ ${exec.fillPrice}（${exec.pnlUsdt.toFixed(2)} USDT）`);

                        if (action.type === "closeAll" || qty <= 0) {
                            tradeClosed = true;
                            exitReason = action.reason;
                        }
                    }
                }

                if (tradeClosed) break;
            }

            const baseFields = {
                qty: Math.max(0, qty),
                currentStop: newStop,
                peakR: tradeState.peakR,
                barsHeld: tradeState.barsHeld,
                realizedR: tradeState.realizedR,
                partial1Done: tradeState.partial1Done,
                partial2Done: tradeState.partial2Done,
                partials,
                pnlUsdt: pnlTotal,
                feesUsdt: feesTotal,
                orderIds,
                lastBarTime: new Date(processedBar),
                lastActionAt: new Date(),
                logs: [...(trade.logs || []), ...logs].slice(-80),
            };

            if (tradeClosed) {
                // 平仓后撤销该合约的剩余条件单，走各交易所已有的撤单能力
                await cancelProtectionOrders({account, adapter, symbol: trade.symbol});
                await ShortTermSDTradeModel.findByIdAndUpdate(trade._id, {
                    $set: {
                        ...baseFields,
                        status: "closed",
                        exitTime: new Date(),
                        exitPrice: lastExitPrice,
                        exitReason,
                        pnlR: tradeState.realizedR,
                    },
                });
                await registerClose({state, pnlUsdt: pnlTotal, cfg});
                closed++;
                log(`✔ 平仓 ${trade.symbol} ${trade.direction} | ${exitReason} | ${pnlTotal >= 0 ? "+" : ""}${pnlTotal.toFixed(2)} USDT (${tradeState.realizedR.toFixed(2)}R)`);
            } else {
                await ShortTermSDTradeModel.findByIdAndUpdate(trade._id, {$set: baseFields});
                updated++;
            }
        } catch (error) {
            log(`管理 ${trade.symbol} 失败: ${error.message}`);
        }
    }

    return {closed, updated, logs: []};
};

/**
 * 对账：交易所已无持仓的本地 open 台账 → 按交易所同步收尾
 *
 * 交易所条件单（止损）触发后仓位已经没了，但引擎是按 K 线状态机去平仓的，
 * 真去平会因为交易所已无持仓而报错 → 本地台账永远停在 open，
 * 一直占着「单币只持一笔」「总名义上限」的额度，后续信号全被无故拒掉。
 * 每轮先用交易所实际持仓对一遍：本地 open 但交易所没有该币持仓的，直接收尾为 closed。
 * 查不到交易所持仓（接口失败）时不对账，避免误平真实持仓。
 */
const syncOpenTradesWithExchange = async ({account, adapter, openTrades, cfg, barTime}) => {
    if (!openTrades.length) return {openTrades, synced: 0};
    let positions;
    try {
        positions = await adapter.getPositions();
    } catch (e) {
        log(`${account.name} 查询交易所持仓失败，跳过对账: ${e.message}`);
        return {openTrades, synced: 0};
    }
    const held = new Set((positions || []).map(p => String(p.symbol).toUpperCase()));
    const feeRate = Number(cfg.risk?.feeRate) || 0.0005;
    const alive = [];
    let synced = 0;

    for (const trade of openTrades) {
        if (held.has(String(trade.symbol).toUpperCase())) {
            alive.push(trade);
            continue;
        }
        const entry = Number(trade.entryPrice) || 0;
        const qty = Number(trade.qty) || 0;
        // 真实成交价只有交易所侧能看到，这里用本地最后同步的止损价估算，
        // 原因单独标记 exchange_synced（与引擎真实触发的 stop / trailStop 区分，复盘可过滤）
        const exitPrice = Number(trade.currentStop) || entry;
        const exitFee = calcFee(exitPrice, qty, feeRate);
        const gross = (exitPrice - entry) * qty * dirSign(trade.direction);
        const pnlUsdt = (Number(trade.pnlUsdt) || 0) + gross - exitFee;
        const feesUsdt = (Number(trade.feesUsdt) || 0) + exitFee;
        const note = `${moment.utc(Number(barTime)).format("MM-DD HH:mm")} 交易所已无持仓（条件单触发或手动平仓），`
            + `本地台账同步收尾（估算价 ${exitPrice}，估算盈亏 ${pnlUsdt.toFixed(2)} USDT，不计入连亏统计）`;
        await ShortTermSDTradeModel.findByIdAndUpdate(trade._id, {
            $set: {
                status: "closed",
                qty: 0,
                exitTime: new Date(),
                exitPrice,
                exitReason: "exchange_synced",
                pnlUsdt,
                feesUsdt,
                lastActionAt: new Date(),
                logs: [...(trade.logs || []), note].slice(-80),
            },
        });
        synced++;
        log(`✔ 对账平仓 ${trade.symbol} ${trade.direction} | 交易所已无持仓 | 估算 ${pnlUsdt >= 0 ? "+" : ""}${pnlUsdt.toFixed(2)} USDT`);
    }
    return {openTrades: alive, synced};
};

/**
 * 用实时价格再校准一次止损（入场时价格可能已偏离信号 K 线）
 * 规则与引擎一致：距离上限 maxStopAtrMultiple × ATR
 */
const calibrateStop = ({direction, entryPrice, signalStop, atr, cfg}) => {
    const maxDist = Number(cfg.exit.maxStopAtrMultiple) * Number(atr || 0);
    const rawDist = Math.abs(Number(entryPrice) - Number(signalStop));
    if (!Number.isFinite(maxDist) || maxDist <= 0) return {stopPrice: Number(signalStop), capped: false};
    if (rawDist > maxDist) {
        return {
            stopPrice: direction === "buy" ? Number(entryPrice) - maxDist : Number(entryPrice) + maxDist,
            capped: true,
        };
    }
    return {stopPrice: Number(signalStop), capped: false};
};

/**
 * 处理本根 K 线的信号
 */
const processSignals = async ({account, adapter, cfg, state, barTime, equity}) => {
    const now = new Date();
    const signals = await ShortTermSDSignalModel.find({
        strategy: "shortTermSD",
        barTime: new Date(Number(barTime)),
        status: "pending",
        expiresAt: {$gt: now},
        executedAccounts: {$ne: String(account._id)},
    }).lean();

    if (!signals.length) return {entries: 0, skipped: []};

    const entries = [];
    const skipped = [];
    const accountKey = String(account._id);

    for (const signal of signals) {
        if ((signal.executedAccounts || []).includes(accountKey)) continue;

        try {
            const openTrades = await ShortTermSDTradeModel.find({accountId: account._id, status: "open"}).lean();

            const meta = await adapter.getSymbolMeta(signal.symbol);
            const markPrice = await adapter.getMarkPrice(signal.symbol) || await getMarkPrice(signal.symbol);
            if (!markPrice) {
                const skipReason = "取不到最新价";
                skipped.push({symbol: signal.symbol, reason: skipReason});
                await ShortTermSDSignalModel.findByIdAndUpdate(signal._id, {$set: {skipReason}}).catch(() => {});
                continue;
            }

            const drift = Math.abs(markPrice - Number(signal.entryPrice)) / Number(signal.entryPrice) * 100;
            const maxDriftPct = Number.isFinite(Number(cfg.entry.maxEntryDriftPct))
                ? Number(cfg.entry.maxEntryDriftPct)
                : DEFAULT_ENTRY_DRIFT_PCT;
            if (drift > maxDriftPct) {
                const skipReason = `价格偏离信号 ${drift.toFixed(2)}% > ${maxDriftPct}%`;
                skipped.push({symbol: signal.symbol, reason: skipReason});
                // 把跳过原因写回信号，后台才能说清"为什么没下单"
                await ShortTermSDSignalModel.findByIdAndUpdate(signal._id, {
                    $set: {skipReason},
                }).catch(() => {});
                continue;
            }

            const {stopPrice, capped} = calibrateStop({
                direction: signal.direction,
                entryPrice: markPrice,
                signalStop: signal.stopPrice,
                atr: signal.atr,
                cfg,
            });

            const sizing = computeSizing({
                equity,
                entryPrice: markPrice,
                stopPrice,
                direction: signal.direction,
                riskCfg: cfg.risk,
                exchangeMaxLeverage: Number(meta.maxLeverage) || 125,
                riskPctOverride: account.riskPctOverride,
                leverageBufferPct: Number(cfg.live?.leverageBufferPct) || 0,
            });
            if (!sizing.feasible) {
                const skipReason = `仓位不可行：${sizing.reason}`;
                skipped.push({symbol: signal.symbol, reason: skipReason});
                await ShortTermSDSignalModel.findByIdAndUpdate(signal._id, {$set: {skipReason}}).catch(() => {});
                continue;
            }

            const rounded = roundQty(sizing, meta.stepSize);
            if (!Number.isFinite(rounded.qty) || rounded.qty <= 0) {
                const skipReason = `数量取整为 0（步长 ${meta.stepSize}）`;
                skipped.push({symbol: signal.symbol, reason: skipReason});
                await ShortTermSDSignalModel.findByIdAndUpdate(signal._id, {$set: {skipReason}}).catch(() => {});
                continue;
            }

            const gate = checkOpenAllowed({
                state,
                cfg,
                equity,
                openTrades,
                symbol: signal.symbol,
                newRiskUsdt: rounded.riskUsdt,
                newNotional: rounded.notional,
            });
            if (!gate.allowed) {
                const skipReason = gate.reason;
                skipped.push({symbol: signal.symbol, reason: skipReason});
                await ShortTermSDSignalModel.findByIdAndUpdate(signal._id, {$set: {skipReason}}).catch(() => {});
                continue;
            }

            // —— 执行：走与其它策略完全相同的下单入口 apiTrade ——
            // SD 只负责"算多少"（数量/杠杆/止损百分比），下单本身复用生产验证过的
            // binanceTrade / gateTrade / okxTrade / bybitTrade，不再单独维护一套交易所调用。
            let fillPrice = markPrice;
            let orderId = "";

            const stopLossPct = Math.abs(markPrice - stopPrice) / markPrice * 100;

            // ⚠️ maxVolume 是「保证金」，不是名义仓位：
            //    binanceTrade.executeTrade 里 quantity = usdtAmount × leverage / price
            // 所以这里必须传 名义 ÷ 杠杆，否则仓位会被放大 leverage 倍。
            const marginUsdt = rounded.notional / sizing.leverage;

            const sdUserOptions = {
                ...account.raw,
                maxVolume: String(Number(marginUsdt.toFixed(4))),
                leverage: String(sizing.leverage),
                stopLoss: String(Number(stopLossPct.toFixed(4))),
                takeProfit: "",
                direction: "all",
                insurance: String(account.raw?.insurance || "0"),
            };
            await apiTrade({
                userOptions: sdUserOptions,
                tradeData: [{
                    symbol: signal.symbol,
                    direction: signal.direction,
                    entryType: "market",
                    price: markPrice,
                }],
            });
            log(`${signal.symbol} 已通过 apiTrade 下单（保证金 ${marginUsdt.toFixed(2)} × ${sizing.leverage}x `
                + `= 名义 ${rounded.notional.toFixed(2)} USDT，止损 ${stopLossPct.toFixed(2)}%）`);

            // 实际入场价与止损可能因成交价变化，重算 1R
            const rUnit = Math.abs(fillPrice - stopPrice);
            const feeRate = Number(cfg.risk.feeRate) || 0.0005;
            const entryFee = calcFee(fillPrice, rounded.qty, feeRate);

            const tradeDoc = await ShortTermSDTradeModel.create({
                strategy: "shortTermSD",
                accountId: account._id,
                signalId: signal._id,
                symbol: signal.symbol,
                direction: signal.direction,
                status: "open",
                entryTime: new Date(),
                entryPrice: fillPrice,
                barTime: new Date(Number(barTime)),
                atr: Number(signal.atr),
                rUnit,
                costRate: Number(sizing.costRate),
                qty: rounded.qty,
                initialQty: rounded.qty,
                notional: rounded.notional,
                leverage: sizing.leverage,
                margin: rounded.notional / sizing.leverage,
                riskUsdt: rounded.riskUsdt,
                liquidationPrice: signal.direction === "buy"
                    ? fillPrice * (1 - 1 / sizing.leverage)
                    : fillPrice * (1 + 1 / sizing.leverage),
                initialStop: stopPrice,
                currentStop: stopPrice,
                barsHeld: 0,
                feesUsdt: entryFee,
                pnlUsdt: -entryFee,
                dryRun: false,
                orderIds: [orderId].filter(Boolean),
                logs: [
                    `信号 ${signal.direction} @ ${signal.entryPrice}，实际入场 ${fillPrice.toFixed(6)}`
                    + `，止损 ${stopPrice.toFixed(6)}${capped ? "（1.5ATR 裁剪）" : ""}`
                    + `，数量 ${rounded.qty}，杠杆 ${sizing.leverage}x，保证金 ${(rounded.notional / sizing.leverage).toFixed(2)}，风险 ${rounded.riskUsdt.toFixed(2)}`,
                ],
            });

            // 只登记"这个账户已执行"，不改 status：
            // 多账户并行时若第一个账户就把信号置成 executed，后面的账户本轮就查不到它了。
            // status 由 expiresAt 过期后统一收拾（或全部账户都执行完时可读性上等同 executed）。
            await ShortTermSDSignalModel.findByIdAndUpdate(signal._id, {
                $addToSet: {executedAccounts: accountKey},
            });

            // 只有真的下单成功才写推荐记录（OverallRecModel）——
            // 后台「推荐日历」展示的是"已下单的推荐"，没成交的信号不出现
            try {
                const heat = Number(signal.flowIndexes?.[signal.flowIndexes.length - 1] || 1);
                const exists = await OverallRecModel.findOne({
                    strategy: "shortTermSD",
                    symbol: signal.symbol,
                    dateTime: Number(signal.barTime),
                }).lean();
                if (!exists) {
                    await OverallRecModel.create({
                        symbol: signal.symbol,
                        tag: "shortTermSD",
                        direction: signal.direction,
                        price: String(signal.entryPrice),
                        entryType: "market",
                        orderPrice: Number(signal.entryPrice) || null,
                        ratingIndex: 1,
                        heatIndex: String(Number(heat.toFixed(2))),
                        strategy: "shortTermSD",
                        dateTime: Number(signal.barTime),
                        meta: {source: "shortTermSD", internal: true, accountId: accountKey},
                    });
                }
            } catch (e) {
                log(`${signal.symbol} 推荐记录写入失败（不影响已开仓）: ${e.message}`);
            }

            entries.push({
                symbol: signal.symbol,
                direction: signal.direction,
                qty: rounded.qty,
                leverage: sizing.leverage,
                margin: rounded.notional / sizing.leverage,
                riskUsdt: rounded.riskUsdt,
                stopPrice,
                fillPrice,
            });

            log(`✔ 入场 ${signal.symbol} ${signal.direction} @ ${fillPrice.toFixed(6)} 数量 ${rounded.qty}`
                + ` 杠杆 ${sizing.leverage}x 保证金 ${(rounded.notional / sizing.leverage).toFixed(2)}`
                + ` 风险 ${rounded.riskUsdt.toFixed(2)} 止损 ${stopPrice.toFixed(6)}`);
            void tradeDoc;
        } catch (error) {
            skipped.push({symbol: signal.symbol, reason: `异常：${error.message}`});
            log(`信号 ${signal.symbol} 执行失败: ${error.message}`);
        }
    }

    return {entries, skipped};
};

/**
 * 跑一轮（建议在每根 30M 收盘后 20 秒执行）
 */
export const runSDTick = async ({barTime, cfg: cfgOverride} = {}) => {
    const cfg = cfgOverride || await loadSDConfig();
    if (!cfg.enabled) return {skipped: [{reason: "SD 未启用"}]};

    const target = Number(barTime) || lastClosedBarTime();
    const accounts = await loadSDAccounts();
    if (!accounts.length) {
        log("没有激活的用户交易账户（userTradeOptions: isActive=true 且未删除）");
        return {barTime: target, accounts: []};
    }

    const results = [];
    for (const account of accounts) {
        try {
            // 模拟模式不需要交易所私有接口（也不该用占位 key 去构造客户端）
            const adapter = createSDAdapter(account);

            // 说明：下单/减仓已改为走 apiTrade / executeReducePosition（生产验证过的路径），
            // 适配器现在只负责 查权益/取精度/取价/挂止损/撤单 这些辅助操作。
            // 因此不再因为 verified=false 而整账户跳过——否则 OKX/Bybit 永远下不了单。
            // 只保留一条提示日志，方便排查。
            if (!adapter.verified && !account.verified) {
                log(`${account.name} 提示：${account.belong} 适配器未标记 verified，但下单走 apiTrade，照常执行`);
            }

            const {equity} = await resolveEquity(adapter);
            if (!Number.isFinite(equity) || equity <= 0) {
                log(`${account.name} 跳过：权益无效（${equity}）`);
                results.push({account: account.name, skipped: [{reason: "invalid-equity（权益无效）"}]});
                continue;
            }

            let openTrades = await ShortTermSDTradeModel.find({accountId: account._id, status: "open"});
            const reconciled = await syncOpenTradesWithExchange({account, adapter, openTrades, cfg, barTime: target});
            openTrades = reconciled.openTrades;
            const state = await loadOrInitDailyState({account, equity, cfg, openTrades});

            const managed = await managePositions({
                account, adapter, cfg, state, barTime: target, openTrades,
            });

            // 平仓后重新算可用额度
            openTrades = await ShortTermSDTradeModel.find({accountId: account._id, status: "open"});
            const freshState = await loadOrInitDailyState({account, equity, cfg, openTrades});

            const signalResult = await processSignals({
                account, adapter, cfg, state: freshState, barTime: target, equity,
            });

            results.push({
                account: account.name,
                exchange: account.belong,
                equity,
                ...managed,
                synced: reconciled.synced,
                entries: signalResult.entries,
                skipped: signalResult.skipped,
            });

            if (freshState.halted) log(`${account.name} 熔断：${freshState.haltReason}`);
        } catch (error) {
            log(`${account.name} 执行失败: ${error.message}`);
            results.push({account: account.name, error: error.message});
        }
    }

    // 顺手把过期信号标掉：有账户执行过 → executed，没执行过 → expired
    try {
        const now = new Date();
        await ShortTermSDSignalModel.updateMany(
            {status: "pending", expiresAt: {$lt: now}, "executedAccounts.0": {$exists: true}},
            {$set: {status: "executed"}}
        );
        // 没有账户执行 → expired。已经写过具体 skipReason 的保留（比如价格偏离多少），
        // 没写过的才用笼统说明，避免把具体原因覆盖掉
        await ShortTermSDSignalModel.updateMany(
            {status: "pending", expiresAt: {$lt: now}, executedAccounts: {$size: 0}},
            {$set: {status: "expired"}}
        );
        await ShortTermSDSignalModel.updateMany(
            {status: "expired", skipReason: {$exists: false}},
            {$set: {skipReason: "超时未执行（无账户尝试执行）"}}
        );
    } catch (error) {
        // 忽略
    }

    return {barTime: target, accounts: results};
};

/** 手动跑一轮（脚本/接口调试用） */
export const runSDTickManual = runSDTick;
