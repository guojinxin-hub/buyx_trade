import express from "express";
import { postRecommendData } from "./postRecommendData";
import { closePositions } from "./closePositions";
import { closeReversePositions } from "./closeReversePositions";
import { closeDirectionalProfitPositions } from "./closeDirectionalProfitPositions";
import { closeAllPositions } from "./closeAllPositions";
import { syncPositions } from "./syncPositions";
import { handleProfitProtection } from '../../dataUtils/profitProtection';
import { triggerFloatingProfitProtection } from '../../dataUtils/floatingProfitProtection';
import { triggerBreakEvenProtection } from '../../dataUtils/breakEvenProtection';
import { triggerLimitEntryManager } from '../../dataUtils/limitEntryManager';
import { getSDStatus, initSDConfig, runSDTickOnce } from "./shortTermSD";
export const tradeRoute = express.Router();
tradeRoute.post('/postRecommendData', postRecommendData)
tradeRoute.post('/closePositions', closePositions)
tradeRoute.post('/closeReversePositions', closeReversePositions)
tradeRoute.post('/closeDirectionalProfitPositions', closeDirectionalProfitPositions)
tradeRoute.post('/closeAllPositions', closeAllPositions)
tradeRoute.post('/sync-positions', syncPositions)

tradeRoute.post('/update-protection-stoploss', handleProfitProtection);
tradeRoute.post('/trigger-floating-profit-protection', triggerFloatingProfitProtection);
tradeRoute.post('/trigger-break-even', triggerBreakEvenProtection);
tradeRoute.post('/trigger-limit-entry-manager', triggerLimitEntryManager);

// 顺势短线 SD（独立策略：独立账户/仓位/止损，不参与上面的通用流程）
tradeRoute.get('/short-term-sd/status', getSDStatus);
tradeRoute.post('/short-term-sd/tick', runSDTickOnce);
tradeRoute.post('/short-term-sd/init-config', initSDConfig);