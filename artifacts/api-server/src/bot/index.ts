import { Telegraf, Markup } from "telegraf";
import { db } from "@workspace/db";
import {
  predictionsTable,
  wingoResultsCache,
  userSettingsTable,
} from "@workspace/db";
import { desc, eq, and, sql } from "drizzle-orm";
import {
  predictLevel1,
  predictLevel2,
  predictLevel3,
  buildRecentResults,
} from "./predictor.js";
import {
  getWingoResult,
  getColorFrequency,
  colorEmoji,
  sizeEmoji,
  checkColorWin,
  WingoColor,
  WingoSize,
} from "./wingo.js";
import { logger } from "../lib/logger.js";
import { fetchLatestResult, validateApiUrl } from "./wingo-fetcher.js";
import crypto from "crypto";

const token = process.env.TELEGRAM_BOT_TOKEN;
if (!token) throw new Error("TELEGRAM_BOT_TOKEN is not set");

export const bot = new Telegraf(token);

// ── Helpers ────────────────────────────────────────────────────────────────

async function getRecentNumbers(limit = 40): Promise<number[]> {
  const rows = await db
    .select({ number: wingoResultsCache.number })
    .from(wingoResultsCache)
    .orderBy(desc(wingoResultsCache.fetchedAt))
    .limit(limit);
  return rows.map((r) => r.number).reverse();
}

async function saveToCache(number: number) {
  const result = getWingoResult(number);
  await db
    .insert(wingoResultsCache)
    .values({
      period: Date.now().toString(),
      number,
      color: result.color,
      size: result.size,
    })
    .onConflictDoNothing();
}

async function getUserSettings(userId: number) {
  const rows = await db
    .select()
    .from(userSettingsTable)
    .where(eq(userSettingsTable.telegramUserId, userId))
    .limit(1);
  return rows[0] ?? { baseBet: 10, currency: "₹", apiUrl: null, apiToken: null };
}

async function saveUserSettings(
  userId: number,
  username: string,
  baseBet: number,
  currency: string
) {
  await db
    .insert(userSettingsTable)
    .values({ telegramUserId: userId, telegramUsername: username, baseBet, currency })
    .onConflictDoUpdate({
      target: userSettingsTable.telegramUserId,
      set: { baseBet, currency, updatedAt: new Date() },
    });
}

async function saveApiSettings(
  userId: number,
  username: string,
  apiUrl: string,
  apiToken: string
) {
  await db
    .insert(userSettingsTable)
    .values({
      telegramUserId: userId,
      telegramUsername: username,
      baseBet: 10,
      currency: "₹",
      apiUrl,
      apiToken,
    })
    .onConflictDoUpdate({
      target: userSettingsTable.telegramUserId,
      set: { apiUrl, apiToken, updatedAt: new Date() },
    });
}

async function getOrCreateWebhookSecret(userId: number, username: string): Promise<string> {
  const rows = await db
    .select()
    .from(userSettingsTable)
    .where(eq(userSettingsTable.telegramUserId, userId))
    .limit(1);

  if (rows[0]?.webhookSecret) return rows[0].webhookSecret;

  const secret = crypto.randomBytes(16).toString("hex");
  await db
    .insert(userSettingsTable)
    .values({
      telegramUserId: userId,
      telegramUsername: username,
      baseBet: 10,
      currency: "₹",
      webhookSecret: secret,
    })
    .onConflictDoUpdate({
      target: userSettingsTable.telegramUserId,
      set: { webhookSecret: secret, updatedAt: new Date() },
    });
  return secret;
}

function getWebhookBaseUrl(): string {
  const domain = process.env.REPLIT_DEV_DOMAIN;
  if (domain) return `https://${domain}`;
  return `http://localhost:${process.env.PORT ?? 3000}`;
}

function buildJsSnippet(webhookUrl: string, secret: string): string {
  return (
    `javascript:(function(){` +
    `var s='${secret}';` +
    `var u='${webhookUrl}/api/webhook/result';` +
    `function send(n,p){` +
    `fetch(u,{method:'POST',headers:{'Content-Type':'application/json'},` +
    `body:JSON.stringify({secret:s,number:n,period:p})})` +
    `.then(r=>r.json()).then(d=>alert('Bot notified! Result: '+n+' | Win: '+d.won))` +
    `.catch(e=>alert('Error: '+e));` +
    `}` +
    `var els=document.querySelectorAll('[class*="number"],[class*="result"],[class*="issue"],[class*="issueNo"]');` +
    `var nums=[];` +
    `els.forEach(function(el){var t=el.textContent.trim();if(/^[0-9]$/.test(t))nums.push(parseInt(t));});` +
    `if(nums.length>0){send(nums[0],null);return;}` +
    `var n=prompt('Auto-detect failed. Enter the result number (0-9):');` +
    `if(n!==null&&n>=0&&n<=9)send(parseInt(n),null);` +
    `})()`
  );
}

// ── Period Number Generator ────────────────────────────────────────────────

function generatePeriodNumber(): string {
  const now = new Date();
  const yyyy = now.getUTCFullYear();
  const mm = String(now.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(now.getUTCDate()).padStart(2, "0");
  // Wingo rounds run every minute; use minutes since midnight as sequence
  const minutesSinceMidnight = now.getUTCHours() * 60 + now.getUTCMinutes();
  const seq = String(minutesSinceMidnight + 1).padStart(4, "0");
  return `${yyyy}${mm}${dd}${seq}`;
}

// ── Martingale Calculator ──────────────────────────────────────────────────
// Wingo color bet pays 2x (net profit = 1x stake)
// Level 1: bet B, profit = +B on win
// Level 2: bet 2B to recover B loss + profit B
// Level 3: bet 4B to recover 3B loss + profit B

function martingale(baseBet: number, level: number): number {
  return baseBet * Math.pow(2, level - 1);
}

function martingaleBlock(
  baseBet: number,
  currency: string,
  currentLevel: number
): string {
  const b1 = martingale(baseBet, 1);
  const b2 = martingale(baseBet, 2);
  const b3 = martingale(baseBet, 3);
  const totalRisk = b1 + b2 + b3;

  const mark = (lvl: number) => (lvl === currentLevel ? "👉" : "  ");

  return (
    `\n💰 *Martingale Bet Plan:*\n` +
    `${mark(1)} 1️⃣ Level 1: *${currency}${b1}*\n` +
    `${mark(2)} 2️⃣ Level 2: *${currency}${b2}* _(if L1 loses)_\n` +
    `${mark(3)} 3️⃣ Level 3: *${currency}${b3}* _(if L2 loses)_\n` +
    `💡 _Max risk: ${currency}${totalRisk} | Profit at any level: ${currency}${baseBet}_`
  );
}

async function getUserState(userId: number): Promise<{
  nextLevel: number;
  cycleId: string;
  lastPred: typeof predictionsTable.$inferSelect | null;
  cycleHistory: typeof predictionsTable.$inferSelect[];
}> {
  const recent = await db
    .select()
    .from(predictionsTable)
    .where(eq(predictionsTable.telegramUserId, userId))
    .orderBy(desc(predictionsTable.createdAt))
    .limit(3);

  if (recent.length === 0) {
    return {
      nextLevel: 1,
      cycleId: crypto.randomUUID(),
      lastPred: null,
      cycleHistory: [],
    };
  }

  const lastPred = recent[0]!;

  if (lastPred.won === null) {
    return {
      nextLevel: lastPred.level,
      cycleId: lastPred.cycleId,
      lastPred,
      cycleHistory: recent.filter((r) => r.cycleId === lastPred.cycleId),
    };
  }

  if (lastPred.won === true) {
    return {
      nextLevel: 1,
      cycleId: crypto.randomUUID(),
      lastPred,
      cycleHistory: [],
    };
  }

  const nextLevel = lastPred.level >= 3 ? 1 : lastPred.level + 1;
  const cycleId = nextLevel === 1 ? crypto.randomUUID() : lastPred.cycleId;
  const cycleHistory = recent.filter((r) => r.cycleId === lastPred.cycleId);

  return { nextLevel, cycleId, lastPred, cycleHistory };
}

function mainMenuKeyboard() {
  return Markup.keyboard([
    ["✅ Enter Result", "🔮 Predict"],
    ["📊 Stats", "📜 History"],
    ["📈 Analysis", "💰 Set Bet"],
    ["🔗 Set API", "🌐 Browser Link"],
    ["🧩 Extension Setup"],
  ]).resize();
}

function numberKeyboard() {
  return Markup.inlineKeyboard([
    [
      Markup.button.callback("0️⃣", "num_0"),
      Markup.button.callback("1️⃣", "num_1"),
      Markup.button.callback("2️⃣", "num_2"),
      Markup.button.callback("3️⃣", "num_3"),
      Markup.button.callback("4️⃣", "num_4"),
    ],
    [
      Markup.button.callback("5️⃣", "num_5"),
      Markup.button.callback("6️⃣", "num_6"),
      Markup.button.callback("7️⃣", "num_7"),
      Markup.button.callback("8️⃣", "num_8"),
      Markup.button.callback("9️⃣", "num_9"),
    ],
  ]);
}

function betAmountKeyboard(currency: string) {
  const amounts = [10, 20, 50, 100, 200, 500, 1000];
  const rows = [];
  for (let i = 0; i < amounts.length; i += 4) {
    rows.push(
      amounts.slice(i, i + 4).map((a) =>
        Markup.button.callback(`${currency}${a}`, `bet_${a}`)
      )
    );
  }
  return Markup.inlineKeyboard(rows);
}

function levelBadge(level: number): string {
  if (level === 1) return "1️⃣ Level 1";
  if (level === 2) return "2️⃣ Level 2";
  return "3️⃣ Level 3";
}

function levelWarning(level: number): string {
  if (level === 1) return "";
  if (level === 2) return "\n⚠️ _Level 1 lost — recovery bet (2×)_";
  return "\n🚨 _Level 1 & 2 lost — final bet (4×)_";
}

// ── Auto Result Checker ──────────────────────────────────────────────────────

// Tracks active auto-check timers so we don't double-schedule
const pendingAutoChecks = new Set<number>(); // predictionId

async function autoCheckResult(
  userId: number,
  predId: number,
  period: string,
  chatId: number
) {
  if (pendingAutoChecks.has(predId)) return;
  pendingAutoChecks.add(predId);

  // Wait 65 seconds for the round to close + result to appear
  await new Promise((r) => setTimeout(r, 65_000));

  try {
    const settings = await getUserSettings(userId);

    if (!settings.apiUrl || !settings.apiToken) {
      pendingAutoChecks.delete(predId);
      return; // No API configured — user must enter manually
    }

    // Attempt to fetch result up to 3 times with 10s gaps
    let apiResult = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      apiResult = await fetchLatestResult(settings.apiUrl, settings.apiToken, period);
      if (apiResult && String(apiResult.period) === period) break;
      if (attempt < 2) await new Promise((r) => setTimeout(r, 10_000));
    }

    if (!apiResult) {
      await bot.telegram.sendMessage(
        chatId,
        `⚠️ _Auto-check failed for period_ \`${period}\`\n_Could not fetch result from your API. Please tap_ ✅ *Enter Result* _manually._`,
        { parse_mode: "Markdown", ...mainMenuKeyboard() }
      );
      pendingAutoChecks.delete(predId);
      return;
    }

    const actualNum = apiResult.number;

    // Check if already resolved
    const existing = await db
      .select()
      .from(predictionsTable)
      .where(eq(predictionsTable.id, predId))
      .limit(1);

    if (!existing[0] || existing[0].won !== null) {
      pendingAutoChecks.delete(predId);
      return;
    }

    // Re-use handleResult logic
    await autoHandleResult(userId, actualNum, chatId);
  } catch (err) {
    logger.error({ err }, "Auto result check failed");
  } finally {
    pendingAutoChecks.delete(predId);
  }
}

async function autoHandleResult(userId: number, actualNum: number, chatId: number) {
  const actualResult = getWingoResult(actualNum);
  await saveToCache(actualNum);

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

  const settings = await getUserSettings(userId);

  if (pending.length === 0) return;

  const pred = pending[0]!;
  const won = checkColorWin(pred.predColor as WingoColor, actualResult);
  const exactNum = pred.predNumber === actualNum;

  await db
    .update(predictionsTable)
    .set({
      actualNumber: actualNum,
      actualColor: actualResult.color,
      actualSize: actualResult.size,
      won,
      period: pred.period ?? Date.now().toString(),
    })
    .where(eq(predictionsTable.id, pred.id));

  const thisBet = martingale(settings.baseBet, pred.level);
  const banner = won ? "🏆 *WIN!*" : "❌ *LOSS*";
  const colorCheck = won
    ? `✅ *${pred.predColor}* was correct!`
    : `❌ *${pred.predColor}* was wrong. Result: ${colorEmoji(actualResult.color as WingoColor)} *${actualResult.color}*`;

  let msg =
    `🤖 _Auto-detected result!_\n\n` +
    `${banner} — ${levelBadge(pred.level)}\n` +
    `━━━━━━━━━━━━━━━━━━\n\n` +
    `🎲 *Result:* \`${actualNum}\` ${colorEmoji(actualResult.color as WingoColor)} *${actualResult.color}* | ${sizeEmoji(actualResult.size)}\n` +
    `🎯 *Prediction:* ${colorEmoji(pred.predColor as WingoColor)} *${pred.predColor}* #${pred.predNumber}\n` +
    `${colorCheck}\n`;

  if (won && exactNum) msg += `🎯 *EXACT NUMBER HIT! Maximum payout!*\n`;

  if (won) {
    const profit = settings.baseBet;
    msg +=
      `\n💰 *Bet:* ${settings.currency}${thisBet} → 💵 *Profit: +${settings.currency}${profit}*\n` +
      `🔄 *Cycle complete! Reset to Level 1*\n` +
      `\n_Tap_ 🔮 *Predict* _for next round_`;
  } else {
    if (pred.level < 3) {
      const nextBet = martingale(settings.baseBet, pred.level + 1);
      msg +=
        `\n💰 *Bet:* ${settings.currency}${thisBet} → ❌ *Lost*\n` +
        `⬆️ *Move to ${levelBadge(pred.level + 1)} — Bet: ${settings.currency}${nextBet}*\n` +
        `\n_Tap_ 🔮 *Predict* _for Level ${pred.level + 1}_`;
    } else {
      msg +=
        `\n💰 *Bet:* ${settings.currency}${thisBet} → ❌ *Lost*\n` +
        `🔄 *All 3 levels used — resetting to Level 1*\n` +
        `\n_Tap_ 🔮 *Predict* _for next cycle_`;
    }
  }

  await bot.telegram.sendMessage(chatId, msg, {
    parse_mode: "Markdown",
    ...mainMenuKeyboard(),
  });
}

// ── Bot Commands ────────────────────────────────────────────────────────────

bot.start(async (ctx) => {
  const name = ctx.from.first_name ?? "there";
  const userId = ctx.from.id;
  const username = ctx.from.username ?? name;
  await ctx.reply(
    `👋 Welcome, *${name}*!\n\n` +
      `I'm your *Wingo 3-Level Predictor* 🎯\n\n` +
      `I use pattern analysis to give you predictions across *3 levels* with a *Martingale bet plan* so you always recover losses and profit:\n\n` +
      `1️⃣ *Level 1* — First prediction + base bet\n` +
      `2️⃣ *Level 2* — If L1 loses, recovery bet (2×)\n` +
      `3️⃣ *Level 3* — If L2 loses, final bet (4×)\n` +
      `✅ *Win at any level = profit on your base bet*\n\n` +
      `*How to use (fully automatic!):*\n` +
      `1️⃣ Tap 💰 *Set Bet* — choose your base bet\n` +
      `2️⃣ After each Wingo round, tap ✅ *Enter Result*\n` +
      `3️⃣ Bot shows win/loss and instantly sends the next prediction\n` +
      `4️⃣ Tap 📜 *History* to see recent Wingo results\n\n` +
      `_Start with_ 💰 *Set Bet* _to configure your amount!_`,
    { parse_mode: "Markdown", ...mainMenuKeyboard() }
  );
  // Send first prediction automatically on start
  await sendNextPrediction(userId, username, ctx.chat.id, (msg, extra) =>
    ctx.reply(msg, extra)
  );
});

bot.help((ctx) => {
  ctx.reply(
    `*🤖 Wingo 3-Level Predictor — Help*\n\n` +
      `✅ *Enter Result* — Submit Wingo result (0–9) → bot auto-predicts next\n` +
      `📜 *History* — Last 20 Wingo results with color summary\n` +
      `📊 *Stats* — Win rates by level + P&L\n` +
      `🕐 *Recent* — Last 10 predictions\n` +
      `📈 *Analysis* — Pattern analysis + Level 1 preview\n` +
      `💰 *Set Bet* — Set your base bet amount\n` +
      `🔗 *Set API* — Connect your 91club API for auto-detection\n` +
      `🌐 *Browser Link* — Get webhook link for browser extension\n\n` +
      `*Martingale Bet Plan:*\n` +
      `Level 1: Bet B → win = profit +B\n` +
      `Level 2: Bet 2B → win = recover L1 loss + profit B\n` +
      `Level 3: Bet 4B → win = recover all losses + profit B\n\n` +
      `*Color Rules:*\n` +
      `🔴 Red: 2, 4, 6, 8 | 🟢 Green: 1, 3, 7, 9\n` +
      `🟣 Violet: 0 (Red+Violet), 5 (Green+Violet)`,
    { parse_mode: "Markdown", ...mainMenuKeyboard() }
  );
});

// ── Set Bet ─────────────────────────────────────────────────────────────────

bot.hears("💰 Set Bet", async (ctx) => {
  const settings = await getUserSettings(ctx.from.id);
  ctx.reply(
    `💰 *Set Your Base Bet*\n\n` +
      `Current: *${settings.currency}${settings.baseBet}*\n\n` +
      `Choose an amount (Martingale auto-calculates Level 2 & 3):\n` +
      `_Level 1: Base | Level 2: 2× | Level 3: 4×_`,
    { parse_mode: "Markdown", ...betAmountKeyboard(settings.currency) }
  );
});

for (const amount of [10, 20, 50, 100, 200, 500, 1000]) {
  bot.action(`bet_${amount}`, async (ctx) => {
    const userId = ctx.from.id;
    const username = ctx.from.username ?? ctx.from.first_name ?? "";
    const settings = await getUserSettings(userId);
    await saveUserSettings(userId, username, amount, settings.currency);
    await ctx.answerCbQuery(`✅ Base bet set to ${settings.currency}${amount}`);
    await ctx.editMessageText(
      `✅ *Base Bet Set!*\n\n` +
        `💰 *Base Bet:* ${settings.currency}${amount}\n\n` +
        `*Your Martingale Plan:*\n` +
        `1️⃣ Level 1: ${settings.currency}${amount}\n` +
        `2️⃣ Level 2: ${settings.currency}${amount * 2} _(if L1 loses)_\n` +
        `3️⃣ Level 3: ${settings.currency}${amount * 4} _(if L2 loses)_\n\n` +
        `💡 _Max risk: ${settings.currency}${amount * 7} | Profit: ${settings.currency}${amount} at any level_\n\n` +
        `_Now tap_ 🔮 *Predict* _to get your first prediction!_`,
      { parse_mode: "Markdown" }
    );
  });
}

bot.command("setbet", async (ctx) => {
  const parts = ctx.message.text.split(" ");
  const amount = parseInt(parts[1] ?? "");
  if (isNaN(amount) || amount < 1) {
    return ctx.reply(
      "Usage: /setbet <amount>\nExample: /setbet 100",
      mainMenuKeyboard()
    );
  }
  const userId = ctx.from.id;
  const username = ctx.from.username ?? ctx.from.first_name ?? "";
  const settings = await getUserSettings(userId);
  await saveUserSettings(userId, username, amount, settings.currency);
  ctx.reply(
    `✅ Base bet set to *${settings.currency}${amount}*\n\n` +
      `Plan: L1 = ${settings.currency}${amount} | L2 = ${settings.currency}${amount * 2} | L3 = ${settings.currency}${amount * 4}`,
    { parse_mode: "Markdown", ...mainMenuKeyboard() }
  );
});

// ── Set API ──────────────────────────────────────────────────────────────────
// Multi-step: URL → Token → Validate

const apiSetupState = new Map<number, { step: "url" | "token"; url?: string }>();

bot.hears("🔗 Set API", async (ctx) => {
  const settings = await getUserSettings(ctx.from.id);
  const status =
    settings.apiUrl
      ? `✅ *Current API:* \`${settings.apiUrl}\`\n🔑 Token: ${settings.apiToken ? "_set_" : "_not set_"}`
      : "❌ *No API configured yet*";

  apiSetupState.set(ctx.from.id, { step: "url" });
  await ctx.reply(
    `🔗 *Connect Your Wingo Platform API*\n\n` +
      `${status}\n\n` +
      `*Step 1/2 — Enter your platform base URL:*\n` +
      `_Example:_ \`https://api.91club.in\`\n\n` +
      `📌 How to get your URL:\n` +
      `Open your Wingo app → DevTools → Network tab → look for API calls to _/api/webapi/_\n\n` +
      `_Or send_ /cancelapi _to cancel._`,
    { parse_mode: "Markdown" }
  );
});

bot.command("cancelapi", (ctx) => {
  apiSetupState.delete(ctx.from.id);
  ctx.reply("❌ API setup cancelled.", mainMenuKeyboard());
});

// ── Browser Link ──────────────────────────────────────────────────────────────

async function sendBrowserLink(userId: number, username: string, replyFn: Function) {
  const secret = await getOrCreateWebhookSecret(userId, username);
  const baseUrl = getWebhookBaseUrl();
  const bookmarklet = buildJsSnippet(baseUrl, secret);

  await replyFn(
    `🌐 *Browser Auto-Detect Setup*\n` +
    `━━━━━━━━━━━━━━━━━━\n\n` +
    `Since 91club blocks server IPs, use this method instead:\n` +
    `*Your browser sends results directly to the bot!*\n\n` +
    `*Option 1 — Bookmarklet (easiest):*\n` +
    `1️⃣ Open 91club in your phone/PC browser\n` +
    `2️⃣ Copy the link below and save it as a bookmark\n` +
    `3️⃣ After each round ends, tap the bookmark\n` +
    `4️⃣ Bot instantly gets the result ✅\n\n` +
    `*Option 2 — Browser Console:*\n` +
    `1️⃣ Open 91club in PC browser\n` +
    `2️⃣ Press F12 → Console tab\n` +
    `3️⃣ Paste the code below and press Enter after each round\n\n` +
    `📎 *Your personal bookmarklet link:*`,
    { parse_mode: "Markdown" }
  );

  // Send bookmarklet as a separate message (too long for one)
  await replyFn(`\`${bookmarklet}\``, { parse_mode: "Markdown" });

  await replyFn(
    `📋 *Quick Console Code:*\n\n` +
    `\`\`\`javascript\n` +
    `fetch('${baseUrl}/api/webhook/result',{\n` +
    `  method:'POST',\n` +
    `  headers:{'Content-Type':'application/json'},\n` +
    `  body:JSON.stringify({\n` +
    `    secret:'${secret}',\n` +
    `    number: NUMBER_HERE\n` +
    `  })\n` +
    `})\n` +
    `\`\`\`\n\n` +
    `_Replace_ \`NUMBER_HERE\` _with the result (0–9) after each round._\n\n` +
    `🔒 _This link is unique to you — don't share it._`,
    { parse_mode: "Markdown" }
  );
}

bot.hears("🌐 Browser Link", async (ctx) => {
  await sendBrowserLink(
    ctx.from.id,
    ctx.from.username ?? ctx.from.first_name ?? "",
    (msg: string, extra?: any) => ctx.reply(msg, extra)
  );
});

bot.command("mylink", async (ctx) => {
  await sendBrowserLink(
    ctx.from.id,
    ctx.from.username ?? ctx.from.first_name ?? "",
    (msg: string, extra?: any) => ctx.reply(msg, extra)
  );
});

// ── /extension — show just the two values needed for the popup ────────────────

bot.command("extension", async (ctx) => {
  const userId = ctx.from.id;
  const username = ctx.from.username ?? ctx.from.first_name ?? "";
  const secret = await getOrCreateWebhookSecret(userId, username);
  const baseUrl = getWebhookBaseUrl();

  await ctx.reply(
    `🧩 *Firefox Extension Setup*\n` +
    `━━━━━━━━━━━━━━━━━━\n\n` +
    `Copy these two values into the extension popup:\n\n` +
    `*1️⃣ Server URL:*\n` +
    `\`${baseUrl}\`\n\n` +
    `*2️⃣ Secret Key:*\n` +
    `\`${secret}\`\n\n` +
    `📌 *How to use:*\n` +
    `1. Open the extension icon in Firefox\n` +
    `2. Paste the Server URL into the URL field\n` +
    `3. Paste the Secret Key into the Secret field\n` +
    `4. Tap *Save & Connect*\n` +
    `5. Open 91club — results auto-send to bot ✅\n\n` +
    `🔒 _Your secret is unique — do not share it._`,
    { parse_mode: "Markdown" }
  );
});

bot.hears("🧩 Extension Setup", async (ctx) => {
  const userId = ctx.from.id;
  const username = ctx.from.username ?? ctx.from.first_name ?? "";
  const secret = await getOrCreateWebhookSecret(userId, username);
  const baseUrl = getWebhookBaseUrl();

  await ctx.reply(
    `🧩 *Firefox Extension Setup*\n` +
    `━━━━━━━━━━━━━━━━━━\n\n` +
    `Copy these two values into the extension popup:\n\n` +
    `*1️⃣ Server URL:*\n` +
    `\`${baseUrl}\`\n\n` +
    `*2️⃣ Secret Key:*\n` +
    `\`${secret}\`\n\n` +
    `📌 *How to use:*\n` +
    `1. Open the extension icon in Firefox\n` +
    `2. Paste the Server URL into the URL field\n` +
    `3. Paste the Secret Key into the Secret field\n` +
    `4. Tap *Save & Connect*\n` +
    `5. Open 91club — results auto-send to bot ✅\n\n` +
    `🔒 _Your secret is unique — do not share it._`,
    { parse_mode: "Markdown" }
  );
});

// ── Shared predict function (used by button + auto-predict after result) ──────

// Map Violet actual color to the dominant betting color so Level 2/3 predictors
// never get stuck following Violet (which only covers 2 numbers out of 10).
function resolveActualColor(
  row: { actualColor?: string | null; actualNumber?: number | null } | undefined,
  fallback: WingoColor
): WingoColor {
  const color = row?.actualColor as WingoColor | null | undefined;
  if (!color) return fallback;
  if (color !== "Violet") return color;
  // Violet = 0 (Red+Violet) or 5 (Green+Violet) — follow the non-Violet side
  return (row?.actualNumber === 0) ? "Red" : "Green";
}

export async function sendNextPrediction(
  userId: number,
  username: string,
  chatId: number,
  replyFn: (msg: string, extra?: any) => Promise<any>
) {
  const [{ nextLevel, cycleId, cycleHistory, lastPred }, recentNumbers, settings] =
    await Promise.all([
      getUserState(userId),
      getRecentNumbers(40),
      getUserSettings(userId),
    ]);

  // ── Guard: don't stack duplicate pending predictions ──────────────────────
  // If there is already a pending prediction (won=null), just re-send it
  // instead of creating a new one. This prevents the predictions from getting
  // stuck when the user taps Predict multiple times or the webhook fires twice.
  if (lastPred && lastPred.won === null) {
    const predSize: WingoSize = (lastPred.predNumber ?? 0) >= 5 ? "Big" : "Small";
    const predColor = lastPred.predColor as WingoColor;
    const currentBet = martingale(settings.baseBet, lastPred.level);
    await replyFn(
      `🎯 *${levelBadge(lastPred.level)} Prediction* _(already active)_\n` +
      `━━━━━━━━━━━━━━━━━━\n\n` +
      `🗓 *Period:* \`${lastPred.period}\`\n` +
      `🎨 *Color:* ${colorEmoji(predColor)} *${predColor}*\n` +
      `📏 *Size:* ${sizeEmoji(predSize)}\n` +
      `🔢 *Number:* #${lastPred.predNumber}\n\n` +
      `👉 *Bet NOW: ${settings.currency}${currentBet}* on ${colorEmoji(predColor)} *${predColor}*\n` +
      `\n_Waiting for this round's result — tap_ ✅ *Enter Result* _when done_`,
      { parse_mode: "Markdown", ...mainMenuKeyboard() }
    );
    return;
  }

  const recentResults = buildRecentResults(recentNumbers);

  let pred;
  if (nextLevel === 1) {
    pred = predictLevel1(recentResults);
  } else if (nextLevel === 2) {
    const level1Row = cycleHistory.find((r) => r.level === 1);
    const level1ActualColor = resolveActualColor(level1Row ?? undefined, "Green");
    pred = predictLevel2(recentResults, level1ActualColor);
  } else {
    const level2Row = cycleHistory.find((r) => r.level === 2);
    const level2ActualColor = resolveActualColor(level2Row ?? undefined, "Red");
    pred = predictLevel3(recentResults, level2ActualColor);
  }

  const period = generatePeriodNumber();
  const predSize: WingoSize = pred.number >= 5 ? "Big" : "Small";

  const [insertedPred] = await db.insert(predictionsTable).values({
    telegramUserId: userId,
    telegramUsername: username,
    level: nextLevel,
    cycleId,
    predColor: pred.color,
    predNumber: pred.number,
    period,
  }).returning();

  const last5 = recentResults
    .slice(-5)
    .map((r) => colorEmoji(r.mixedColors[0]!))
    .join(" ");

  const currentBet = martingale(settings.baseBet, nextLevel);

  const msg =
    `🎯 *${levelBadge(nextLevel)} Prediction*\n` +
    `━━━━━━━━━━━━━━━━━━\n\n` +
    `🗓 *Period:* \`${period}\`\n` +
    `🎨 *Color:* ${colorEmoji(pred.color)} *${pred.color}*\n` +
    `📏 *Size:* ${sizeEmoji(predSize)}\n` +
    `🔢 *Number:* #${pred.number}\n\n` +
    `🧠 *Strategy:* ${pred.strategy}\n` +
    `📈 *Confidence:* ${pred.confidence}\n` +
    `🕐 *Last 5:* ${last5 || "—"}\n` +
    levelWarning(nextLevel) +
    `\n` +
    martingaleBlock(settings.baseBet, settings.currency, nextLevel) +
    `\n\n👉 *Bet NOW: ${settings.currency}${currentBet}* on ${colorEmoji(pred.color)} *${pred.color}* (${sizeEmoji(predSize)})\n` +
    `\n_After the round, tap_ ✅ *Enter Result*`;

  await replyFn(msg, { parse_mode: "Markdown", ...mainMenuKeyboard() });

  if (insertedPred && settings.apiUrl && settings.apiToken) {
    await replyFn(
      `🤖 _Auto-detect is ON — I'll check the result in ~65 seconds for period_ \`${period}\``,
      { parse_mode: "Markdown" }
    );
    autoCheckResult(userId, insertedPred.id, period, chatId).catch((e) =>
      logger.error({ e }, "autoCheckResult error")
    );
  }
}

// ── Predict button (kept for manual use) ─────────────────────────────────────

bot.hears("🔮 Predict", async (ctx) => {
  const userId = ctx.from.id;
  const username = ctx.from.username ?? ctx.from.first_name ?? "User";
  try {
    await sendNextPrediction(userId, username, ctx.chat.id, (msg, extra) =>
      ctx.reply(msg, extra)
    );
  } catch (err) {
    logger.error({ err }, "Error generating prediction");
    ctx.reply("❌ Error. Please try again.");
  }
});

bot.command("predict", async (ctx) => {
  const userId = ctx.from.id;
  const username = ctx.from.username ?? ctx.from.first_name ?? "User";
  try {
    await sendNextPrediction(userId, username, ctx.chat.id, (msg, extra) =>
      ctx.reply(msg, extra)
    );
  } catch (err) {
    logger.error({ err }, "Error generating prediction");
    ctx.reply("❌ Error. Please try again.");
  }
});

// ── Enter Result ─────────────────────────────────────────────────────────────

bot.hears("✅ Enter Result", (ctx) => {
  ctx.reply("🎲 *What was the Wingo result?*\nTap the number (0–9):", {
    parse_mode: "Markdown",
    ...numberKeyboard(),
  });
});

async function handleResult(
  userId: number,
  username: string,
  chatId: number,
  actualNum: number,
  replyFn: (msg: string, extra?: any) => Promise<any>
) {
  const actualResult = getWingoResult(actualNum);
  await saveToCache(actualNum);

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

  const settings = await getUserSettings(userId);

  if (pending.length === 0) {
    await replyFn(
      `✅ *Result saved:* \`${actualNum}\` ${colorEmoji(actualResult.color as WingoColor)} *${actualResult.color}*\n\n` +
        `_No pending prediction — generating one for you now..._`,
      { parse_mode: "Markdown", ...mainMenuKeyboard() }
    );
    await sendNextPrediction(userId, username, chatId, replyFn);
    return;
  }

  const pred = pending[0]!;
  const won = checkColorWin(pred.predColor as WingoColor, actualResult);
  const exactNum = pred.predNumber === actualNum;

  await db
    .update(predictionsTable)
    .set({
      actualNumber: actualNum,
      actualColor: actualResult.color,
      actualSize: actualResult.size,
      won,
      period: Date.now().toString(),
    })
    .where(eq(predictionsTable.id, pred.id));

  const thisBet = martingale(settings.baseBet, pred.level);
  const banner = won ? "🏆 *WIN!*" : "❌ *LOSS*";
  const colorCheck = won
    ? `✅ *${pred.predColor}* was correct!`
    : `❌ *${pred.predColor}* was wrong. Result: ${colorEmoji(actualResult.color as WingoColor)} *${actualResult.color}*`;

  let msg =
    `${banner} — ${levelBadge(pred.level)}\n` +
    `━━━━━━━━━━━━━━━━━━\n\n` +
    `🎲 *Result:* \`${actualNum}\` ${colorEmoji(actualResult.color as WingoColor)} *${actualResult.color}* | ${sizeEmoji(actualResult.size)}\n` +
    `🎯 *Prediction:* ${colorEmoji(pred.predColor as WingoColor)} *${pred.predColor}* #${pred.predNumber}\n` +
    `${colorCheck}\n`;

  if (won && exactNum) {
    msg += `🎯 *EXACT NUMBER HIT! Maximum payout!*\n`;
  }

  if (won) {
    msg +=
      `\n💰 *Bet:* ${settings.currency}${thisBet} → 💵 *Profit: +${settings.currency}${settings.baseBet}*\n` +
      `🔄 *Cycle complete! Generating Level 1 for next round...*`;
  } else if (pred.level < 3) {
    const nextBet = martingale(settings.baseBet, pred.level + 1);
    msg +=
      `\n💰 *Bet:* ${settings.currency}${thisBet} → ❌ *Lost*\n` +
      `⬆️ *Move to ${levelBadge(pred.level + 1)} — Generating recovery prediction...*\n` +
      `_Bet: ${settings.currency}${nextBet}_`;
  } else {
    msg +=
      `\n💰 *Bet:* ${settings.currency}${thisBet} → ❌ *Lost*\n` +
      `🔄 *All 3 levels used — resetting to Level 1...*`;
  }

  await replyFn(msg, { parse_mode: "Markdown", ...mainMenuKeyboard() });

  // Auto-predict the next round immediately
  await sendNextPrediction(userId, username, chatId, replyFn);
}

for (let i = 0; i <= 9; i++) {
  bot.action(`num_${i}`, async (ctx) => {
    const userId = ctx.from.id;
    const username = ctx.from.username ?? ctx.from.first_name ?? "User";
    const chatId = ctx.chat?.id ?? userId;
    await ctx.answerCbQuery(`Result: ${i}`);
    await ctx.editMessageText(`✅ Result entered: *${i}*`, {
      parse_mode: "Markdown",
    });
    await handleResult(userId, username, chatId, i, (msg, extra) =>
      ctx.reply(msg, extra)
    );
  });
}

// ── Stats ────────────────────────────────────────────────────────────────────

bot.hears("📊 Stats", async (ctx) => {
  const userId = ctx.from.id;
  try {
    const [rows, settings] = await Promise.all([
      db
        .select()
        .from(predictionsTable)
        .where(
          and(
            eq(predictionsTable.telegramUserId, userId),
            sql`${predictionsTable.won} IS NOT NULL`
          )
        ),
      getUserSettings(userId),
    ]);

    if (rows.length === 0) {
      return ctx.reply(
        "📊 No completed predictions yet.\nTap 💰 *Set Bet* then 🔮 *Predict* to start!",
        { parse_mode: "Markdown", ...mainMenuKeyboard() }
      );
    }

    const total = rows.length;
    const wins = rows.filter((r) => r.won).length;
    const losses = total - wins;
    const pct = (n: number, d: number) =>
      d === 0 ? "0.0" : ((n / d) * 100).toFixed(1);

    const lvl1 = rows.filter((r) => r.level === 1);
    const lvl2 = rows.filter((r) => r.level === 2);
    const lvl3 = rows.filter((r) => r.level === 3);
    const lvl1Wins = lvl1.filter((r) => r.won).length;
    const lvl2Wins = lvl2.filter((r) => r.won).length;
    const lvl3Wins = lvl3.filter((r) => r.won).length;

    // Streak calculation
    const sorted = [...rows].sort(
      (a, b) =>
        new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()
    );
    let curStreak = 0;
    let maxStreak = 0;
    let curType: "win" | "loss" | null = null;
    for (const r of sorted) {
      const type = r.won ? "win" : "loss";
      if (type === curType) {
        curStreak++;
        if (type === "win" && curStreak > maxStreak) maxStreak = curStreak;
      } else {
        curStreak = 1;
        curType = type;
      }
    }

    // P&L estimate using Martingale
    let pnl = 0;
    for (const r of rows) {
      const bet = martingale(settings.baseBet, r.level);
      pnl += r.won ? settings.baseBet : -bet;
    }

    const last10 = rows
      .slice(-10)
      .map((r) => (r.won ? "✅" : "❌"))
      .join("");

    await ctx.reply(
      `📊 *Your Stats*\n` +
        `━━━━━━━━━━━━━━━━━━\n\n` +
        `📋 Total: *${total}*  ✅ Win: *${wins}*  ❌ Loss: *${losses}*\n` +
        `🏆 Overall Win Rate: *${pct(wins, total)}%*\n\n` +
        `*Per Level:*\n` +
        `1️⃣ Level 1: ${lvl1Wins}/${lvl1.length} (${pct(lvl1Wins, lvl1.length)}%)\n` +
        `2️⃣ Level 2: ${lvl2Wins}/${lvl2.length} (${pct(lvl2Wins, lvl2.length)}%)\n` +
        `3️⃣ Level 3: ${lvl3Wins}/${lvl3.length} (${pct(lvl3Wins, lvl3.length)}%)\n\n` +
        `🔥 Best Win Streak: *${maxStreak}*\n` +
        `📈 Last 10: ${last10}\n\n` +
        `💰 *Est. P&L* (base ${settings.currency}${settings.baseBet}): ` +
        `*${pnl >= 0 ? "+" : ""}${settings.currency}${pnl}*`,
      { parse_mode: "Markdown", ...mainMenuKeyboard() }
    );
  } catch (err) {
    logger.error({ err }, "Error fetching stats");
    ctx.reply("❌ Error fetching stats.");
  }
});

// ── Recent ───────────────────────────────────────────────────────────────────

bot.hears("🕐 Recent", async (ctx) => {
  const userId = ctx.from.id;
  try {
    const [rows, settings] = await Promise.all([
      db
        .select()
        .from(predictionsTable)
        .where(eq(predictionsTable.telegramUserId, userId))
        .orderBy(desc(predictionsTable.createdAt))
        .limit(10),
      getUserSettings(userId),
    ]);

    if (rows.length === 0) {
      return ctx.reply(
        "🕐 No predictions yet. Tap 🔮 *Predict* to get started!",
        { parse_mode: "Markdown", ...mainMenuKeyboard() }
      );
    }

    let msg = `🕐 *Last ${rows.length} Predictions*\n━━━━━━━━━━━━━━━━━━\n\n`;

    for (const r of rows) {
      const hasResult = r.won !== null;
      const status = !hasResult ? "⏳" : r.won ? "✅ WIN" : "❌ LOSS";
      const bet = martingale(settings.baseBet, r.level);

      msg += `${levelBadge(r.level)} — ${status}\n`;
      msg += `  ${colorEmoji(r.predColor as WingoColor)} *${r.predColor}* #${r.predNumber} | Bet: ${settings.currency}${bet}`;

      if (hasResult) {
        msg += ` → 🎲 ${r.actualNumber} ${colorEmoji(r.actualColor as WingoColor)}`;
      }
      msg += "\n\n";
    }

    await ctx.reply(msg, { parse_mode: "Markdown", ...mainMenuKeyboard() });
  } catch (err) {
    logger.error({ err }, "Error fetching recent.");
    ctx.reply("❌ Error fetching recent predictions.");
  }
});

// ── Analysis ─────────────────────────────────────────────────────────────────

bot.hears("📈 Analysis", async (ctx) => {
  try {
    const recentNumbers = await getRecentNumbers(30);

    if (recentNumbers.length < 5) {
      return ctx.reply(
        "📈 Not enough data yet. Enter at least 5 results first!",
        { parse_mode: "Markdown", ...mainMenuKeyboard() }
      );
    }

    const recentResults = buildRecentResults(recentNumbers);
    const freq = getColorFrequency(recentResults);
    const total = recentResults.length;
    const pct = (n: number) => ((n / total) * 100).toFixed(1);

    const last10 = recentNumbers
      .slice(-10)
      .map((n) => {
        const r = getWingoResult(n);
        return `${colorEmoji(r.mixedColors[0]!)}${n}`;
      })
      .join(" ");

    const streak = (() => {
      const last = recentResults[recentResults.length - 1]!;
      const sc = last.mixedColors[0]!;
      let len = 1;
      for (let i = recentResults.length - 2; i >= 0; i--) {
        if (recentResults[i]!.mixedColors.includes(sc)) len++;
        else break;
      }
      return { color: sc, len };
    })();

    const bigCnt = recentResults.filter((r) => r.size === "Big").length;
    const smallCnt = total - bigCnt;
    const pred1 = predictLevel1(recentResults);

    await ctx.reply(
      `📈 *Pattern Analysis* (last ${total} rounds)\n` +
        `━━━━━━━━━━━━━━━━━━\n\n` +
        `🎨 *Color Frequency:*\n` +
        `🔴 Red: ${freq.Red} (${pct(freq.Red)}%)\n` +
        `🟢 Green: ${freq.Green} (${pct(freq.Green)}%)\n` +
        `🟣 Violet: ${freq.Violet} (${pct(freq.Violet)}%)\n\n` +
        `📏 *Big / Small:*\n` +
        `🔼 Big (5–9): ${bigCnt} | 🔽 Small (0–4): ${smallCnt}\n\n` +
        `🔥 *Current Streak:* ${streak.len}× ${colorEmoji(streak.color as WingoColor)} ${streak.color}\n\n` +
        `🕐 *Last 10:*\n${last10}\n\n` +
        `🧠 *Level 1 Prediction:*\n` +
        `${colorEmoji(pred1.color)} *${pred1.color}* #${pred1.number}\n` +
        `_${pred1.strategy}_`,
      { parse_mode: "Markdown", ...mainMenuKeyboard() }
    );
  } catch (err) {
    logger.error({ err }, "Error in analysis");
    ctx.reply("❌ Error generating analysis.");
  }
});

bot.command("result", async (ctx) => {
  const userId = ctx.from.id;
  const username = ctx.from.username ?? ctx.from.first_name ?? "User";
  const chatId = ctx.chat.id;
  const args = ctx.message.text.split(" ").slice(1);
  const numStr = args[0];
  if (!numStr || isNaN(parseInt(numStr))) {
    return ctx.reply("🎲 *Enter the result number:*", {
      parse_mode: "Markdown",
      ...numberKeyboard(),
    });
  }
  const num = parseInt(numStr);
  if (num < 0 || num > 9) return ctx.reply("❌ Number must be 0–9");
  await handleResult(userId, username, chatId, num, (msg, extra) =>
    ctx.reply(msg, extra)
  );
});

// ── History ───────────────────────────────────────────────────────────────────

bot.hears("📜 History", async (ctx) => {
  try {
    const rows = await db
      .select()
      .from(wingoResultsCache)
      .orderBy(desc(wingoResultsCache.fetchedAt))
      .limit(20);

    if (rows.length === 0) {
      return ctx.reply(
        "📜 No result history yet.\nEnter at least one result first using ✅ *Enter Result*.",
        { parse_mode: "Markdown", ...mainMenuKeyboard() }
      );
    }

    const lines = rows
      .slice()
      .reverse()
      .map((r, i) => {
        const res = getWingoResult(r.number);
        const c = colorEmoji(res.mixedColors[0]!);
        const s = res.size === "Big" ? "🔼" : "🔽";
        return `${String(rows.length - i).padStart(2, " ")}. ${c} *${r.number}* ${s} ${res.size}`;
      });

    // Summary row
    const numbers = rows.map((r) => r.number);
    const reds = numbers.filter((n) => getWingoResult(n).mixedColors.includes("Red" as WingoColor)).length;
    const greens = numbers.filter((n) => getWingoResult(n).mixedColors.includes("Green" as WingoColor)).length;
    const bigs = numbers.filter((n) => n >= 5).length;

    await ctx.reply(
      `📜 *Last ${rows.length} Wingo Results*\n━━━━━━━━━━━━━━━━━━\n\n` +
        lines.join("\n") +
        `\n\n━━━━━━━━━━━━━━━━━━\n` +
        `🔴 Red: *${reds}*  🟢 Green: *${greens}*\n` +
        `🔼 Big: *${bigs}*  🔽 Small: *${numbers.length - bigs}*`,
      { parse_mode: "Markdown", ...mainMenuKeyboard() }
    );
  } catch (err) {
    logger.error({ err }, "Error fetching history");
    ctx.reply("❌ Error fetching history.");
  }
});

// ── API Setup text interceptor ────────────────────────────────────────────────

bot.on("text", async (ctx) => {
  const userId = ctx.from.id;
  const state = apiSetupState.get(userId);
  const text = ctx.message.text.trim();

  if (!state) {
    return ctx.reply("Use the menu buttons below 👇", mainMenuKeyboard());
  }

  if (state.step === "url") {
    // Validate basic URL format
    if (!text.startsWith("http://") && !text.startsWith("https://")) {
      return ctx.reply(
        "❌ That doesn't look like a valid URL. It should start with `https://`\n\nTry again or send /cancelapi",
        { parse_mode: "Markdown" }
      );
    }
    // Normalise trailing slash
    const cleanUrl = text.replace(/\/$/, "");
    apiSetupState.set(userId, { step: "token", url: cleanUrl });
    return ctx.reply(
      `✅ URL saved: \`${cleanUrl}\`\n\n` +
        `*Step 2/2 — Enter your auth token:*\n` +
        `_This is the_ \`token\` _value from your app's network requests (in request headers or cookies)._\n\n` +
        `_Or send_ /cancelapi _to cancel._`,
      { parse_mode: "Markdown" }
    );
  }

  if (state.step === "token") {
    const apiUrl = state.url!;
    const apiToken = text;

    apiSetupState.delete(userId);

    await ctx.reply("🔄 Validating connection...", { parse_mode: "Markdown" });

    const username = ctx.from.username ?? ctx.from.first_name ?? "";
    const validation = await validateApiUrl(apiUrl, apiToken);

    if (validation.ok) {
      await saveApiSettings(userId, username, apiUrl, apiToken);
      return ctx.reply(
        `🎉 *API Connected Successfully!*\n\n` +
          `${validation.message}\n\n` +
          `🤖 *Auto-detect is now ON!*\n` +
          `After each prediction, I'll automatically fetch the result and tell you win or loss — no manual entry needed!\n\n` +
          `_Tap_ 🔮 *Predict* _to get started._`,
        { parse_mode: "Markdown", ...mainMenuKeyboard() }
      );
    } else {
      return ctx.reply(
        `${validation.message}\n\n` +
          `*Possible reasons:*\n` +
          `• Wrong base URL (try without /api/... suffix)\n` +
          `• Token expired — log in again and copy a fresh token\n` +
          `• Platform blocks Replit IPs\n\n` +
          `_Tap_ 🔗 *Set API* _to try again._`,
        { parse_mode: "Markdown", ...mainMenuKeyboard() }
      );
    }
  }
});

export async function startBot() {
  try {
    await bot.launch();
    logger.info("Telegram bot started successfully");
  } catch (err) {
    logger.error({ err }, "Failed to start Telegram bot");
    throw err;
  }
}

process.once("SIGINT", () => bot.stop("SIGINT"));
process.once("SIGTERM", () => bot.stop("SIGTERM"));
