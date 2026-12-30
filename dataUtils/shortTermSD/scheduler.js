/**
 * SD 调度器：每根 30M 收盘后 20 秒跑一轮
 *
 * 时序：
 *   引擎（buydip_engine）在 :05 秒扫信号并落库
 *   交易服务（buyx_trade）在 :20 秒读信号 → 入场 + 管理持仓
 * 两者都按 UTC 对齐 30M 边界，中间留 15 秒给引擎写库。
 *
 * 启动时补跑一轮，但只会管理已有持仓；上一根的过期信号不会被执行（expiresAt 校验）。
 */
import schedule from "node-schedule";
import moment from "moment";
import {loadSDConfig} from "./config";
import {runSDTick} from "./engine";

const log = (...args) => console.log("[SD-SCHED]", moment().format("YYYY-MM-DD HH:mm:ss"), ...args);

let isRunning = false;

const safeTick = async (reason) => {
    if (isRunning) {
        log(`上一轮（${reason}）仍在执行，跳过`);
        return;
    }
    isRunning = true;
    try {
        const cfg = await loadSDConfig();
        if (!cfg.enabled) return;
        const result = await runSDTick({cfg});
        // 注意：a.skipped 有两种形态——账号级跳过的字符串（"adapter-unverified" 等）
        // 和信号级跳过的数组 [{symbol, reason}]，这里都要兼容
        const skippedText = (skipped) => {
            if (!skipped) return "";
            if (typeof skipped === "string") return skipped;
            if (Array.isArray(skipped)) {
                return skipped.map(s => (typeof s === "string" ? s : `${s.symbol || ""}${s.reason || ""}`)).join("; ");
            }
            return String(skipped);
        };
        const summary = (result.accounts || []).map(a => {
            const sk = skippedText(a.skipped);
            return `${a.account} 权益 ${Number(a.equity || 0).toFixed(2)}`
                + ` 平仓 ${a.closed || 0} 对账 ${a.synced || 0} 更新 ${a.updated || 0} 入场 ${(a.entries || []).length}`
                + `${sk ? ` 跳过[${sk}]` : ""}`
                + `${a.error ? ` 错误[${a.error}]` : ""}`;
        }).join(" | ");
        if (summary) log(`${reason} 完成 → ${summary}`);
    } catch (error) {
        log(`${reason} 执行失败: ${error.message}`);
        console.error(error);
    } finally {
        isRunning = false;
    }
};

export const startShortTermSDScheduler = async () => {
    try {
        const cfg = await loadSDConfig();

        // ⚠️ 定时任务必须无条件注册：enabled 在每轮 safeTick 里实时判断。
        // 如果在这里就 return，服务启动时 SD 恰好是关闭状态，之后在后台打开也不会生效
        // （之前就是这样：调度器启动那一刻 enabled=false 直接退出，永远不再创建任务）。
        const delaySec = Math.max(0, Math.min(300, Number(cfg.live?.execDelaySec) || 20));
        const rule = new schedule.RecurrenceRule();
        rule.tz = "Etc/UTC";
        rule.minute = [0, 30];
        rule.second = delaySec;
        schedule.scheduleJob(rule, () => safeTick("30M 常规"));

        // 每 30 分钟刷新一次权益/回撤基准（不交易，只更新熔断依据）
        const rule30 = new schedule.RecurrenceRule();
        rule30.tz = "Etc/UTC";
        rule30.minute = 5;
        rule30.second = 0;
        schedule.scheduleJob(rule30, () => safeTick("整点巡检"));

        log(`SD 调度器已注册（每根 30M 收盘后 ${delaySec}s 执行，整点 :05 巡检）`);
        if (!cfg.enabled) {
            log("当前 SD 未启用，每轮会跳过；后台打开开关后下一轮自动生效，无需重启");
        } else {
            // 启动补跑（只管理已有持仓）
            safeTick("启动补跑");
        }
    } catch (error) {
        log(`启动失败: ${error.message}`);
    }
};

/** 手动触发一次（接口/脚本） */
/**
 * 立即执行一轮（供引擎推送 / 手动触发）
 * @param {number} [barTime] 指定 K 线时间，不传则用最近已收盘的 30M
 */
export const triggerSDTick = async (barTime) => {
    const cfg = await loadSDConfig();
    return await runSDTick({cfg, barTime: Number(barTime) || undefined});
};
