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
import {ShortTermSDSignalModel, ShortTermSDTradeModel} from "buydip_scheme";
import {loadSDConfig, loadSDAccounts} from "./config";
import {createSDAdapter} from "./exchange";
import {computeSizing, roundQty} from "./sizing";
import {stepTrade} from "./exits";
import {getKlines30m, closedKlines, emaLast, getMarkPrice, lastClosedBarTime} from "./marketData";
import {checkOpenAllowed, loadOrInitDailyState, registerClose} from "./state";

const log = (...args) => console.log("[SD-TRADE]", moment().format("YYYY-MM-DD HH:mm:ss"), ...args);

// 入场价相对信号价允许的最大偏离（后台 entry.maxEntryDriftPct 可调，这里是兜底）
const DEFAULT_ENTRY_DRIFT_PCT = 0.5;

const dirSign = (direction) => (direction === "buy" ? 1 : -1);

/** 干跑权益：初始模拟资金 + 全部已平仓盈亏 */
const simulateEquity = async (account) => {
    const agg = await ShortTermSDTradeModel.aggregate([
        { $match: {accountId: account._id, status: "closed"} },
        { $group: {_id: null, pnl: {$sum: "$pnlUsdt"}} },
    ]);
    const realized = Number(agg?.[0]?.pnl) || 0;
    return Number(account.manualEquity) + realized;
};

const resolveEquity = async (account, adapter) => {
    if (account.dryRun || account.equitySource === "manual") {
        const eq = account.dryRun ? await simulateEquity(account) : Number(account.manualEquity);
        return {equity: eq, source: account.dryRun ? "simulated" : "manual"};
    }
    const {equity} = await adapter.fetchEquity();
    return {equity: Number(equity) || 0, source: "exchange"};
};

/** 手续费（双边，按成交额） */
const calcFee = (price, qty, feeRate) => Number(price) * Number(qty) * Number(feeRate);

/**
 * 执行一个出场动作
 * @returns {Promise<{fillPrice:number, pnlUsdt:number, fee:number, orderId:string}>}
 */
const executeExitAction = async ({account, adapter, trade, action, qty, cfg}) => {
    const feeRate = Number(cfg.risk.feeRate) || 0.0005;
    const direction = trade.direction;
    const entry = Number(trade.entryPrice);
    let fillPrice = Number(action.price);
    let res = null;

    if (!account.dryRun) {
        res = await adapter.reducePosition(trade.symbol, direction, qty);
        if (Number(res?.fillPrice) > 0) fillPrice = Number(res.fillPrice);
        if (Number(res?.qty) > 0 && Number(res.qty) < qty) qty = Number(res.qty);
    }

    const gross = (fillPrice - entry) * qty * dirSign(direction);
    const fee = calcFee(fillPrice, qty, feeRate) + calcFee(entry, qty, feeRate);

    return {
        fillPrice,
        qty,
        pnlUsdt: gross - fee,
        fee,
        orderId: !account.dryRun ? (res?.orderId || "") : "",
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
                        if (!account.dryRun) {
                            const res = await adapter.placeStop(trade.symbol, trade.direction, newStop, qty);
                            if (res?.orderId) orderIds.push(res.orderId);
                        }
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
                if (!account.dryRun) {
                    await adapter.cancelStops(trade.symbol);
                }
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

            // 模拟模式不依赖交易所私有接口：合约精度用默认值，价格走公开行情
            let meta;
            if (account.dryRun) {
                meta = {stepSize: 0.001, tickSize: 0.01, maxLeverage: Number(cfg.risk.maxLeverage)};
            } else {
                meta = await adapter.getSymbolMeta(signal.symbol);
            }
            const markPrice = account.dryRun
                ? await getMarkPrice(signal.symbol)
                : (await adapter.getMarkPrice(signal.symbol) || await getMarkPrice(signal.symbol));
            if (!markPrice) {
                skipped.push({symbol: signal.symbol, reason: "取不到最新价"});
                continue;
            }

            const drift = Math.abs(markPrice - Number(signal.entryPrice)) / Number(signal.entryPrice) * 100;
            const maxDriftPct = Number.isFinite(Number(cfg.entry.maxEntryDriftPct))
                ? Number(cfg.entry.maxEntryDriftPct)
                : DEFAULT_ENTRY_DRIFT_PCT;
            if (drift > maxDriftPct) {
                skipped.push({symbol: signal.symbol, reason: `价格偏离信号 ${drift.toFixed(2)}% > ${maxDriftPct}%`});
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
                skipped.push({symbol: signal.symbol, reason: `仓位不可行：${sizing.reason}`});
                continue;
            }

            const rounded = roundQty(sizing, meta.stepSize);
            if (!Number.isFinite(rounded.qty) || rounded.qty <= 0) {
                skipped.push({symbol: signal.symbol, reason: `数量取整为 0（步长 ${meta.stepSize}）`});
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
                skipped.push({symbol: signal.symbol, reason: gate.reason});
                continue;
            }

            // —— 执行 ——
            let fillPrice = markPrice;
            let orderId = "";
            let stopOrderId = "";

            if (account.dryRun) {
                const slip = Number(cfg.risk.slippageRate) || 0;
                fillPrice = signal.direction === "buy" ? markPrice * (1 + slip) : markPrice * (1 - slip);
            } else {
                await adapter.setLeverage(signal.symbol, sizing.leverage);
                const res = await adapter.placeMarket(signal.symbol, signal.direction, rounded.qty);
                orderId = res?.orderId || "";
                if (Number(res?.fillPrice) > 0) fillPrice = Number(res.fillPrice);
                const stopRes = await adapter.placeStop(signal.symbol, signal.direction, stopPrice, rounded.qty);
                stopOrderId = stopRes?.orderId || "";
            }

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
                dryRun: !!account.dryRun,
                orderIds: [orderId, stopOrderId].filter(Boolean),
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
                + ` 风险 ${rounded.riskUsdt.toFixed(2)} 止损 ${stopPrice.toFixed(6)}${account.dryRun ? "（模拟）" : ""}`);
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
        log("没有激活的 SD 账户（shortTermSDAccount.isActive=true）");
        return {barTime: target, accounts: []};
    }

    const results = [];
    for (const account of accounts) {
        try {
            // 模拟模式不需要交易所私有接口（也不该用占位 key 去构造客户端）
            const adapter = account.dryRun ? null : createSDAdapter(account);

            if (!account.dryRun && !adapter.verified && !account.verified) {
                log(`${account.name} 跳过：${account.belong} 适配器尚未实盘核对（请先 verification 后再打开）`);
                results.push({account: account.name, skipped: "adapter-unverified"});
                continue;
            }

            const {equity, source} = await resolveEquity(account, adapter);
            if (!Number.isFinite(equity) || equity <= 0) {
                log(`${account.name} 跳过：权益无效（${equity}）`);
                results.push({account: account.name, skipped: "invalid-equity"});
                continue;
            }

            let openTrades = await ShortTermSDTradeModel.find({accountId: account._id, status: "open"});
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
                dryRun: !!account.dryRun,
                equity,
                equitySource: source,
                ...managed,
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
        await ShortTermSDSignalModel.updateMany(
            {status: "pending", expiresAt: {$lt: now}, executedAccounts: {$size: 0}},
            {$set: {status: "expired", skipReason: "超时未执行（价格偏离或账户未就绪）"}}
        );
    } catch (error) {
        // 忽略
    }

    return {barTime: target, accounts: results};
};

/** 手动跑一轮（脚本/接口调试用） */
export const runSDTickManual = runSDTick;
