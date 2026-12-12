/**
 * SD 适配器下单连通性测试
 *
 * 目的：用最小金额在 Binance(测试网) / OKX(真实) 各下一单并立即平仓，
 *       验证适配器的签名、参数、返回值是否正确（这正是 verified=false 的部分）。
 *
 * 用法：
 *   npx babel-node script/sd-test-order.js [OKX|Binance] [SYMBOL] [NOTIONAL_USDT]
 *   例：npx babel-node script/sd-test-order.js OKX DOGE 1
 */
import dotenv from "dotenv"; dotenv.config({path: ".env"});
import {mongodbConnect, UserTradeOptionsModel} from "buydip_scheme";
import {createSDAdapter} from "../dataUtils/shortTermSD/exchange";

const EXCHANGE = process.argv[2] || "OKX";
const SYMBOL = (process.argv[3] || "DOGE").toUpperCase();
const NOTIONAL = Number(process.argv[4] || 1);

const log = (...a) => console.log(...a);

const main = async () => {
    await mongodbConnect(process.env.MONGODB_URI);

    // 找该交易所的账户（优先 testnet 标记与请求匹配的）
    const acc = await UserTradeOptionsModel.findOne({
        belong: EXCHANGE,
        isActive: true,
        isDelete: {$ne: true},
        userId: {$ne: null},
    }).sort({createdAt: 1}).lean();

    if (!acc) { log(`✘ 找不到 ${EXCHANGE} 账户`); process.exit(2); }
    log(`账户：${EXCHANGE} userId=${acc.userId} testnet=${acc.isTestOption}`);

    const adapter = createSDAdapter({
        _id: acc._id,
        belong: acc.belong,
        apiKey: acc.apiKey,
        apiSecret: acc.apiSecret,
        passphrase: acc.passphrase,
        isTestnet: !!acc.isTestOption,
    });
    log(`适配器已验证标记：verified=${adapter.verified}（false 不影响本次直连测试）`);

    // 1) 精度
    log(`\n[1] 取合约精度 ${SYMBOL}`);
    let meta;
    try {
        meta = await adapter.getSymbolMeta(SYMBOL);
        log(`    stepSize=${meta.stepSize} tickSize=${meta.tickSize} maxLeverage=${meta.maxLeverage}`);
    } catch (e) {
        log(`    ✘ 失败：${e.message}`);
        process.exit(3);
    }

    // 2) 权益
    log(`\n[2] 查权益`);
    let equity = 0, available = 0;
    try {
        const r = await adapter.fetchEquity();
        equity = Number(r.equity) || 0;
        available = Number(r.available) || 0;
        log(`    equity=${equity} available=${available}`);
    } catch (e) {
        log(`    ✘ 失败：${e.message}`);
    }

    // 3) 最新价
    log(`\n[3] 取最新价`);
    let price = 0;
    try {
        price = Number(await adapter.getMarkPrice(SYMBOL));
        log(`    ${SYMBOL} = ${price}`);
    } catch (e) {
        log(`    ✘ 失败：${e.message}`);
        process.exit(3);
    }
    if (!price) { log("✘ 取不到价格"); process.exit(3); }

    // 4) 算数量：按目标名义金额，向下取整到 stepSize
    const step = Number(meta.stepSize) || 0.001;
    let qty = Math.floor((NOTIONAL / price) / step) * step;
    qty = Number(qty.toFixed(10));
    log(`\n[4] 目标名义 ${NOTIONAL} USDT ÷ ${price} = ${(NOTIONAL / price).toFixed(8)}，按 stepSize ${step} 取整 → qty=${qty}`);
    if (qty <= 0) {
        log(`    ✘ 数量为 0：${NOTIONAL} USDT 低于最小下单量（最小约 ${(step * price).toFixed(4)} USDT）`);
        log(`    建议换更小单价的币种，或提高金额到 ${Math.ceil(step * price * 1.2)} USDT`);
        process.exit(4);
    }

    // 5) 设杠杆（用 1x，最安全）
    log(`\n[5] 设杠杆 ${SYMBOL} = 1x`);
    try {
        await adapter.setLeverage(SYMBOL, 1);
        log("    ✔ 成功");
    } catch (e) {
        log(`    ⚠ 失败（可能已有持仓/挂单）：${e.message}`);
    }

    // 6) 市价开空
    log(`\n[6] 市价开空 ${SYMBOL} qty=${qty}`);
    let order = null;
    try {
        order = await adapter.placeMarket(SYMBOL, "sell", qty);
        log(`    ✔ orderId=${order?.orderId} fillPrice=${order?.fillPrice} qty=${order?.qty}`);
    } catch (e) {
        log(`    ✘ 下单失败：${e.message}`);
        if (e.response) log(`    响应：${JSON.stringify(e.response.data || e.response).slice(0, 500)}`);
        process.exit(5);
    }

    // 7) 查询持仓确认
    log(`\n[7] 查持仓`);
    try {
        const pos = await adapter.getPosition(SYMBOL);
        log(`    ${pos ? `${pos.direction} qty=${pos.qty} 入场=${pos.entryPrice} 标记价=${pos.markPrice}` : "无持仓（可能已成交但未同步）"}`);
    } catch (e) {
        log(`    ⚠ 查询失败：${e.message}`);
    }

    // 8) 平仓
    log(`\n[8] 平仓 ${SYMBOL}`);
    try {
        const r = await adapter.reducePosition(SYMBOL, "sell", qty);
        log(`    ✔ orderId=${r?.orderId} fillPrice=${r?.fillPrice} qty=${r?.qty}`);
    } catch (e) {
        log(`    ✘ 平仓失败：${e.message}`);
        log(`    ⚠ 请手动到交易所平掉 ${SYMBOL} 空单！`);
        if (e.response) log(`    响应：${JSON.stringify(e.response.data || e.response).slice(0, 500)}`);
        process.exit(6);
    }

    log(`\n${"=".repeat(60)}\n✔ ${EXCHANGE} ${SYMBOL} 下单+平仓全流程通过\n${"=".repeat(60)}`);
    process.exit(0);
};

main().catch(e => { console.error("异常:", e.message); process.exit(1); });
