import { Router } from "express";
import { db } from "@workspace/db";
import { userSettingsTable, predictionsTable, wingoResultsCache } from "@workspace/db";
import { eq, and, desc, sql } from "drizzle-orm";
import { getWingoResult, checkColorWin } from "../bot/wingo.js";
import { bot, sendNextPrediction } from "../bot/index.js";
import { logger } from "../lib/logger.js";

const router = Router();

function martingale(baseBet: number, level: number): number {
  return baseBet * Math.pow(2, level - 1);
}

function colorEmoji(color: string): string {
  if (color === "Red") return "🔴";
  if (color === "Green") return "🟢";
  return "🟣";
}

function sizeEmoji(size: string): string {
  return size === "Big" ? "🔼 Big" : "🔽 Small";
}

function levelBadge(level: number): string {
  if (level === 1) return "1️⃣ Level 1";
  if (level === 2) return "2️⃣ Level 2";
  return "3️⃣ Level 3";
}

// POST /api/webhook/result
// Called from the user's browser script with their secret key
router.post("/webhook/result", async (req, res) => {
  try {
    const { secret, number, period } = req.body as {
      secret?: string;
      number?: number | string;
      period?: string;
    };

    if (!secret) {
      return res.status(400).json({ ok: false, error: "Missing secret" });
    }

    const num = Number(number);
    if (isNaN(num) || num < 0 || num > 9) {
      return res.status(400).json({ ok: false, error: "Invalid number (must be 0-9)" });
    }

    // Find the user by webhook secret
    const rows = await db
      .select()
      .from(userSettingsTable)
      .where(eq(userSettingsTable.webhookSecret, secret))
      .limit(1);

    if (rows.length === 0) {
      return res.status(401).json({ ok: false, error: "Invalid secret" });
    }

    const settings = rows[0]!;
    const userId = settings.telegramUserId;

    // Find pending prediction
    const pending = await db
      .select()
      .from(predictionsTable)
      .where(
        and(
          eq(predictionsTable.telegramUserId, userId),
          sql`${predictionsTable.won} IS NULL`
        )
      )
      .orderBy(desc(predictionsTable.createdAt))
      .limit(1);

    // Save to cache
    const actualResult = getWingoResult(num);
    await db
      .insert(wingoResultsCache)
      .values({
        period: period ?? Date.now().toString(),
        number: num,
        color: actualResult.color,
        size: actualResult.size,
      })
      .onConflictDoNothing();

    const sendMsg = (text: string, extra?: any) =>
      bot.telegram.sendMessage(userId, text, extra);

    if (pending.length === 0) {
      // No pending prediction — notify and auto-generate one now
      await sendMsg(
        `🤖 *Auto-result received!*\n\nResult: \`${num}\` ${colorEmoji(actualResult.color)} *${actualResult.color}* | ${sizeEmoji(actualResult.size)}\n\n_Generating next prediction..._`,
        { parse_mode: "Markdown" }
      );
      // Auto-predict so user doesn't need to tap anything
      sendNextPrediction(
        userId,
        settings.telegramUsername ?? "",
        userId,
        sendMsg
      ).catch((e) => logger.error({ e }, "auto-predict error (no pending)"));
      return res.json({ ok: true, won: null, message: "Result saved, auto-predicting" });
    }

    const pred = pending[0]!;
    const won = checkColorWin(pred.predColor as any, actualResult);
    const exactNum = pred.predNumber === num;

    await db
      .update(predictionsTable)
      .set({
        actualNumber: num,
        actualColor: actualResult.color,
        actualSize: actualResult.size,
        won,
        period: period ?? pred.period ?? Date.now().toString(),
      })
      .where(eq(predictionsTable.id, pred.id));

    const thisBet = martingale(settings.baseBet, pred.level);
    const banner = won ? "🏆 *WIN!*" : "❌ *LOSS*";
    const colorCheck = won
      ? `✅ *${pred.predColor}* was correct!`
      : `❌ *${pred.predColor}* was wrong. Result: ${colorEmoji(actualResult.color)} *${actualResult.color}*`;

    let msg =
      `🤖 _Auto-detected from browser!_\n\n` +
      `${banner} — ${levelBadge(pred.level)}\n` +
      `━━━━━━━━━━━━━━━━━━\n\n` +
      `🎲 *Result:* \`${num}\` ${colorEmoji(actualResult.color)} *${actualResult.color}* | ${sizeEmoji(actualResult.size)}\n` +
      `🎯 *Prediction:* ${colorEmoji(pred.predColor)} *${pred.predColor}* #${pred.predNumber}\n` +
      `${colorCheck}\n`;

    if (won && exactNum) msg += `🎯 *EXACT NUMBER HIT! Maximum payout!*\n`;

    if (won) {
      msg +=
        `\n💰 *Bet:* ${settings.currency}${thisBet} → 💵 *Profit: +${settings.currency}${settings.baseBet}*\n` +
        `🔄 *Cycle complete! Generating next prediction...*`;
    } else if (pred.level < 3) {
      const nextBet = martingale(settings.baseBet, pred.level + 1);
      msg +=
        `\n💰 *Bet:* ${settings.currency}${thisBet} → ❌ *Lost*\n` +
        `⬆️ *Move to ${levelBadge(pred.level + 1)} — Bet: ${settings.currency}${nextBet}*\n` +
        `_Generating Level ${pred.level + 1} prediction..._`;
    } else {
      msg +=
        `\n💰 *Bet:* ${settings.currency}${thisBet} → ❌ *Lost*\n` +
        `🔄 *All 3 levels used — resetting. Generating next prediction...*`;
    }

    await sendMsg(msg, { parse_mode: "Markdown" });

    // Auto-generate next prediction immediately — no need to tap Predict
    sendNextPrediction(
      userId,
      settings.telegramUsername ?? "",
      userId,
      sendMsg
    ).catch((e) => logger.error({ e }, "auto-predict error (after result)"));

    return res.json({ ok: true, won, number: num });
  } catch (err) {
    logger.error({ err }, "Webhook error");
    return res.status(500).json({ ok: false, error: "Internal error" });
  }
});

export default router;
