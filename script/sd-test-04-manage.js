/**
 * SD 测试 4/4：推进持仓管理（逐根 30M），验证出场状态机
 */
import dotenv from "dotenv"; dotenv.config({path: ".env"});
import {mongodbConnect, ShortTermSDTradeModel, ShortTermSDStateModel, ShortTermSDAccountModel} from "buydip_scheme";
import {loadSDConfig} from "../dataUtils/shortTermSD/config";
import {runSDTick} from "../dataUtils/shortTermSD/engine";
import {getKlines30m, closedKlines, lastClosedBarTime} from "../dataUtils/shortTermSD/marketData";

const BAR = 30 * 60 * 1000;

const main = async () => {
    await mongodbConnect(process.env.MONGODB_URI);
    const cfg = await loadSDConfig();
    const acc = await ShortTermSDAccountModel.findOne({name: "SD-TEST-模拟"}).lean();
    const trade = await ShortTermSDTradeModel.findOne({accountId: acc._id, status: "open"});
    if (!trade) { console.log("无持仓"); process.exit(2); }
    console.log(`当前持仓：${trade.symbol} ${trade.direction} 入场=${trade.entryPrice.toFixed(2)} 止损=${trade.currentStop.toFixed(2)} 1R=${trade.rUnit.toFixed(2)} 数量=${trade.qty}`);

    const lastBar = lastClosedBarTime();
    console.log(`\n逐根推进到最新 K 线 ${new Date(lastBar).toISOString()}（每次只前推 1 根，模拟真实调度）`);

    // 从入场 K 线之后开始，一次推进一根
    let cursor = trade.barTime.getTime() + BAR;
    let step = 0;
    while (cursor <= lastBar && step < 200) {
        const r = await runSDTick({barTime: cursor, cfg});
        const a = r.accounts?.[0] || {};
        if (a.closed || a.updated) {
            const t = await ShortTermSDTradeModel.findById(trade._id).lean();
            console.log(`  [${new Date(cursor).toISOString()}] 平仓${a.closed || 0} 更新${a.updated || 0}`
                + ` → 状态=${t.status} 止损=${t.currentStop?.toFixed(2)} barsHeld=${t.barsHeld} peakR=${t.peakR?.toFixed(2)} 已落袋=${t.realizedR?.toFixed(2)}R`);
            if (t.status === "closed") {
                console.log(`\n✔ 已平仓：${t.exitReason} 出场价=${t.exitPrice?.toFixed(2)} 盈亏=${t.pnlUsdt?.toFixed(2)} USDT (${t.pnlR?.toFixed(2)}R)`);
                (t.logs || []).slice(-6).forEach(l => console.log(`   · ${l}`));
                break;
            }
        }
        cursor += BAR;
        step++;
    }

    const final = await ShortTermSDTradeModel.findById(trade._id).lean();
    const state = await ShortTermSDStateModel.findOne({accountId: acc._id}).lean();
    console.log(`\n最终：状态=${final.status} barsHeld=${final.barsHeld} 当前止损=${final.currentStop?.toFixed(2)} 峰值R=${final.peakR?.toFixed(2)}`);
    console.log(`当日状态：权益起${state.equityStart} 现${state.equityNow} 已实现${state.realizedPnl} 连亏${state.consecutiveLosses}`);
    process.exit(0);
};
main().catch(e => { console.error(e); process.exit(1); });
