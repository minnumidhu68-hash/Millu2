import axios from "axios";
import { logger } from "../lib/logger.js";

export interface WingoApiResult {
  period: string;
  number: number;
  color: string;
  size: string;
}

// Known API endpoint paths used by common Wingo platforms
const API_PATHS = [
  "/api/webapi/GetNoaverageEmerdList",
  "/api/webapi/GetEmerdList",
  "/webapi/GetNoaverageEmerdList",
];

// Common request bodies (typeId 1 = 1-min Wingo)
function buildBody(typeId = 1) {
  return { pageSize: 10, pageNo: 1, typeId, language: 0 };
}

// Normalise colour strings from various platforms
function normaliseColor(raw: string): string {
  const s = raw.toLowerCase();
  if (s.includes("red")) return "Red";
  if (s.includes("green")) return "Green";
  if (s.includes("violet") || s.includes("purple")) return "Violet";
  return raw;
}

function normaliseSize(raw: string): string {
  const s = raw.toLowerCase();
  if (s.includes("big") || s === "b") return "Big";
  if (s.includes("small") || s === "s") return "Small";
  return raw;
}

// Try to parse a result list from the response body (handles multiple platform formats)
function parseResultList(data: any): WingoApiResult[] {
  const list: any[] =
    data?.data?.list ??
    data?.data?.data ??
    data?.list ??
    data?.result ??
    [];

  if (!Array.isArray(list) || list.length === 0) return [];

  return list
    .map((item: any) => {
      const period =
        item.issueNumber ?? item.period ?? item.issue ?? item.periodNum ?? "";
      const numRaw =
        item.number ?? item.num ?? item.openCode ?? item.result ?? "";
      const number = parseInt(String(numRaw), 10);
      const color = normaliseColor(
        item.colour ?? item.color ?? item.openColor ?? ""
      );
      const size = normaliseSize(
        item.big_small ?? item.size ?? item.bigSmall ?? item.openSize ?? ""
      );
      return { period: String(period), number, color, size };
    })
    .filter((r) => !isNaN(r.number));
}

// Attempt a single API call
async function tryFetch(
  baseUrl: string,
  path: string,
  token: string
): Promise<WingoApiResult[]> {
  const url = baseUrl.replace(/\/$/, "") + path;
  const headers: Record<string, string> = {
    "Content-Type": "application/json;charset=UTF-8",
    Accept: "application/json",
    "User-Agent": "okhttp/4.9.1",
  };
  if (token) headers["token"] = token;

  const res = await axios.post(url, buildBody(1), {
    headers,
    timeout: 8000,
    validateStatus: () => true,
  });

  if (res.status !== 200 || typeof res.data !== "object") return [];
  return parseResultList(res.data);
}

// Main exported function: fetch latest Wingo results for a period
// Returns null if nothing could be fetched
export async function fetchLatestResult(
  baseUrl: string,
  token: string,
  expectedPeriod?: string
): Promise<WingoApiResult | null> {
  for (const path of API_PATHS) {
    try {
      const results = await tryFetch(baseUrl, path, token);
      if (results.length === 0) continue;

      if (expectedPeriod) {
        const match = results.find((r) => r.period === expectedPeriod);
        if (match) return match;
        // Return most recent if expected period not found yet
        return results[0] ?? null;
      }

      return results[0] ?? null;
    } catch (err: any) {
      logger.debug({ err: err?.message, path }, "API path failed");
    }
  }
  return null;
}

// Validate that a base URL is reachable and returns Wingo data
export async function validateApiUrl(
  baseUrl: string,
  token: string
): Promise<{ ok: boolean; message: string }> {
  try {
    for (const path of API_PATHS) {
      const results = await tryFetch(baseUrl, path, token);
      if (results.length > 0) {
        return {
          ok: true,
          message: `✅ Connected! Got ${results.length} results. Latest period: ${results[0]?.period}`,
        };
      }
    }
    return {
      ok: false,
      message:
        "❌ Connected but got no data. Check the URL is a Wingo platform and the token is valid.",
    };
  } catch (err: any) {
    return {
      ok: false,
      message: `❌ Could not connect: ${err?.message ?? "Unknown error"}`,
    };
  }
}
