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
        const summary = (result.accounts || []).map(a =>
            `${a.account}${a.dryRun ? "(模拟)" : ""} 权益 ${Number(a.equity || 0).toFixed(2)}`
            + ` 平仓 ${a.closed || 0} 更新 ${a.updated || 0} 入场 ${(a.entries || []).length}`
            + `${(a.skipped || []).length ? ` 跳过[${(a.skipped || []).map(s => s.reason).join("; ")}]` : ""}`
        ).join(" | ");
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
        if (!cfg.enabled) {
            log("SD 未启用（shortTermSDConfig.enabled=false），调度器不启动");
            return;
        }

        // 启动补跑（只管理已有持仓）
        safeTick("启动补跑");

        // 执行延迟秒数可后台配（live.execDelaySec），避免和引擎抢同一条信号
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

        log(`SD 调度器已启动（每根 30M 收盘后 ${delaySec}s 执行，整点 :05 巡检）`);
    } catch (error) {
        log(`启动失败: ${error.message}`);
    }
};

/** 手动触发一次（接口/脚本） */
export const triggerSDTick = async () => {
    const cfg = await loadSDConfig();
    return await runSDTick({cfg});
};
