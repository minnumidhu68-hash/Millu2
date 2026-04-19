import {
  WingoColor,
  WingoResult,
  getWingoResult,
  getColorFrequency,
  getNumbersForColor,
} from "./wingo.js";

export interface SinglePrediction {
  color: WingoColor;
  number: number;
  confidence: string;
  strategy: string;
}

// ── Helpers ────────────────────────────────────────────────────────────────

function getCurrentStreak(results: WingoResult[]): {
  color: WingoColor;
  length: number;
} | null {
  if (results.length === 0) return null;
  const last = results[results.length - 1]!;
  const sc = last.mixedColors[0]!;
  let length = 1;
  for (let i = results.length - 2; i >= 0; i--) {
    if (results[i]!.mixedColors.includes(sc)) length++;
    else break;
  }
  return { color: sc, length };
}

function antiColor(c: WingoColor): WingoColor {
  if (c === "Red") return "Green";
  if (c === "Green") return "Red";
  // Violet (0=Red side, 5=Green side) — default to Green as the safer opposite
  return "Green";
}

function detectAlternating(results: WingoResult[]): boolean {
  if (results.length < 6) return false;
  const last6 = results.slice(-6).map((r) => r.mixedColors[0]!);
  for (let i = 0; i < 5; i++) {
    if (last6[i] === last6[i + 1]) return false;
  }
  return true;
}

function bestNumberForColor(color: WingoColor, recentNums: number[]): number {
  const candidates = getNumbersForColor(color);
  const freq = new Map<number, number>();
  for (const n of candidates) freq.set(n, 0);
  for (const n of recentNums) {
    if (candidates.includes(n)) freq.set(n, (freq.get(n) ?? 0) + 1);
  }
  let leastFreq = Infinity;
  let pick = candidates[0]!;
  for (const [num, cnt] of freq.entries()) {
    if (cnt < leastFreq) {
      leastFreq = cnt;
      pick = num;
    }
  }
  return pick;
}

// ── Level 1 — Primary pattern analysis ────────────────────────────────────

export function predictLevel1(results: WingoResult[]): SinglePrediction {
  const recentNums = results.map((r) => r.number);

  // No history at all — alternate between Red and Green based on time
  if (results.length === 0) {
    const color: WingoColor = Date.now() % 2 === 0 ? "Red" : "Green";
    const candidates = getNumbersForColor(color);
    const number = candidates[Math.floor(Math.random() * candidates.length)]!;
    return {
      color,
      number,
      confidence: "Low — enter results to improve predictions",
      strategy: "No history yet — enter results after each round to build patterns",
    };
  }

  // 1–2 results: apply basic last-result logic
  if (results.length < 3) {
    const last = results[results.length - 1]!.mixedColors[0]!;
    const streak = getCurrentStreak(results);
    // If same color appeared twice, predict reversal
    const color: WingoColor =
      streak && streak.length >= 2 ? antiColor(streak.color) : antiColor(last);
    return {
      color,
      number: bestNumberForColor(color, recentNums),
      confidence: "Low — enter more results for better predictions",
      strategy:
        streak && streak.length >= 2
          ? `${streak.color} appeared twice — predicting reversal`
          : `Predict opposite of last result (${last})`,
    };
  }

  const freq20 = getColorFrequency(results.slice(-20));
  const streak = getCurrentStreak(results);
  const alternating = detectAlternating(results);
  const last = results[results.length - 1]!.mixedColors[0]!;

  // Very strong streak (4+) → almost always reverses
  if (streak && streak.length >= 4) {
    const color = antiColor(streak.color);
    return {
      color,
      number: bestNumberForColor(color, recentNums),
      confidence: "Very High",
      strategy: `${streak.length}× ${streak.color} streak — strong reversal`,
    };
  }

  // Alternating pattern → predict opposite of last
  if (alternating) {
    const color = antiColor(last);
    return {
      color,
      number: bestNumberForColor(color, recentNums),
      confidence: "High",
      strategy: "Alternating RGRG pattern — predict opposite",
    };
  }

  // Streak of 3 → likely to reverse
  if (streak && streak.length === 3) {
    const color = antiColor(streak.color);
    return {
      color,
      number: bestNumberForColor(color, recentNums),
      confidence: "High",
      strategy: `3× ${streak.color} in a row — reversal expected`,
    };
  }

  // Streak of 2 → lean toward reversal
  if (streak && streak.length === 2) {
    const color = antiColor(streak.color);
    return {
      color,
      number: bestNumberForColor(color, recentNums),
      confidence: "Medium-High",
      strategy: `2× ${streak.color} — predict reversal`,
    };
  }

  // Frequency imbalance in last 20 → predict the underdue color
  const redCnt = freq20.Red;
  const greenCnt = freq20.Green;
  if (redCnt !== greenCnt) {
    const color: WingoColor = redCnt < greenCnt ? "Red" : "Green";
    return {
      color,
      number: bestNumberForColor(color, recentNums),
      confidence: "Medium",
      strategy: `${color} is underdue (R:${redCnt} G:${greenCnt} in last 20)`,
    };
  }

  // Default: predict opposite of last result
  const color = antiColor(last);
  return {
    color,
    number: bestNumberForColor(color, recentNums),
    confidence: "Medium",
    strategy: `Predict opposite of last result (${last})`,
  };
}

// ── Level 2 — Follow the winner from Level 1 + verify with analysis ────────
// Level 1 LOST → we know what color actually won. Predict that color.
// Rationale: colors tend to repeat or the opposite has been tried and failed.

export function predictLevel2(
  results: WingoResult[],
  level1ActualColor: WingoColor  // the color that appeared when Level 1 lost
): SinglePrediction {
  const recentNums = results.map((r) => r.number);

  // Follow the winner (the color that just appeared)
  // but check if it's now on a streak — if so, it might reverse
  const streak = getCurrentStreak(results);

  let color: WingoColor;
  let strategy: string;

  if (streak && streak.length >= 3 && streak.color === level1ActualColor) {
    // The winner color is now on a streak of 3+ — switch away
    color = antiColor(level1ActualColor);
    strategy = `${level1ActualColor} lost Level 1 & now on ${streak.length}× streak — switching to ${color}`;
  } else {
    // Follow the winner — predict what just appeared
    color = level1ActualColor;
    strategy = `Follow the winner: ${level1ActualColor} appeared in last round — repeat likely`;
  }

  return {
    color,
    number: bestNumberForColor(color, recentNums),
    confidence: "High",
    strategy,
  };
}

// ── Level 3 — Follow the winner from Level 2 + strongest analysis ──────────
// Level 1 and Level 2 BOTH lost. Two rounds have passed.
// Predict what appeared in Level 2 (follow the winner again)
// AND verify with pattern analysis for maximum confidence.

export function predictLevel3(
  results: WingoResult[],
  level2ActualColor: WingoColor  // the color that appeared when Level 2 lost
): SinglePrediction {
  const recentNums = results.map((r) => r.number);
  const streak = getCurrentStreak(results);

  let color: WingoColor;
  let strategy: string;

  if (streak && streak.length >= 4) {
    // Strong streak after 2 consecutive losses — it must break now
    color = antiColor(streak.color);
    strategy = `${streak.length}× ${streak.color} streak after 2 losses — STRONG reversal signal`;
  } else if (streak && streak.length >= 2 && streak.color === level2ActualColor) {
    // Level 2 winner is repeating — switch away
    color = antiColor(level2ActualColor);
    strategy = `${level2ActualColor} repeating (${streak.length}×) — switching for Level 3`;
  } else {
    // Follow Level 2 winner (what appeared last round)
    color = level2ActualColor;
    strategy = `Follow Level 2 winner: ${level2ActualColor} — two-loss recovery`;
  }

  return {
    color,
    number: bestNumberForColor(color, recentNums),
    confidence: "Very High",
    strategy,
  };
}

export function buildRecentResults(cachedNumbers: number[]): WingoResult[] {
  return cachedNumbers.map((n) => getWingoResult(n));
}
