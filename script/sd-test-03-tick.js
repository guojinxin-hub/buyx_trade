/**
 * SD 完整流程测试 3/3：交易端执行（dryRun，写生产库）
 * 运行：npx babel-node script/sd-test-03-tick.js
 */
import dotenv from "dotenv"; dotenv.config({path: ".env"});
import {mongodbConnect, ShortTermSDSignalModel, ShortTermSDTradeModel, ShortTermSDStateModel, ShortTermSDAccountModel} from "buydip_scheme";
import {loadSDConfig} from "../dataUtils/shortTermSD/config";
import {runSDTick} from "../dataUtils/shortTermSD/engine";

const main = async () => {
    await mongodbConnect(process.env.MONGODB_URI);
    const cfg = await loadSDConfig();
    const acc = await ShortTermSDAccountModel.findOne({name: "SD-TEST-模拟", isActive: true}).lean();
    if (!acc) { console.log("找不到测试账户"); process.exit(2); }
    console.log(`账户：${acc.name} 权益源=${acc.equitySource} 模拟=${acc.dryRun} 模拟权益=${acc.manualEquity}`);

    const sig = await ShortTermSDSignalModel.findOne({symbol: "BTC", barTime: new Date("2026-12-04T07:30:00Z")}).lean();
    console.log(`测试信号：${sig ? `${sig.symbol} ${sig.direction} 止损${sig.stopPrice} 状态=${sig.status}` : "不存在"}`);

    console.log("\n===== 执行 tick =====");
    const result = await runSDTick({barTime: Date.parse("2026-12-04T07:30:00Z"), cfg});
    console.log(JSON.stringify(result, null, 2).slice(0, 2500));

    const trades = await ShortTermSDTradeModel.find({accountId: acc._id}).lean();
    console.log(`\n===== 持仓台账（${trades.length} 条）=====`);
    trades.forEach(t => {
        console.log(`  ${t.symbol} ${t.direction} 状态=${t.status} 入场${t.entryPrice?.toFixed(2)} 数量${t.qty}`
            + ` 杠杆${t.leverage}x 保证金${t.margin?.toFixed(2)} 风险${t.riskUsdt?.toFixed(2)}`
            + ` 止损${t.initialStop?.toFixed(2)} 1R=${t.rUnit?.toFixed(2)}`);
        (t.logs || []).forEach(l => console.log(`     · ${l}`));
    });

    const state = await ShortTermSDStateModel.findOne({accountId: acc._id}).lean();
    console.log(`\n状态：权益起${state?.equityStart} 现${state?.equityNow} 风险占用${state?.riskUsed?.toFixed(2)} 连亏${state?.consecutiveLosses} 熔断=${state?.halted}`);
    process.exit(0);
};
main().catch(e => { console.error(e); process.exit(1); });
