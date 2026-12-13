import crypto from "crypto";
import fs from "fs/promises";

type ServiceAccountCredentials = {
  client_email: string;
  private_key: string;
  token_uri?: string;
};

type CachedToken = {
  accessToken: string;
  expiresAt: number;
};

type CachedSheetData = {
  text: string;
  fetchedAt: number;
};

const SCOPES = "https://www.googleapis.com/auth/spreadsheets.readonly";
const TOKEN_TTL_BUFFER_MS = 60_000;
const SHEET_CACHE_TTL_MS = 60_000;

let cachedToken: CachedToken | null = null;
let cachedSheet: CachedSheetData | null = null;

function base64UrlEncode(input: string | Buffer): string {
  return Buffer.from(input)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

async function loadCredentials(): Promise<ServiceAccountCredentials> {
  if (process.env.GOOGLE_SERVICE_ACCOUNT_JSON) {
    const parsed = JSON.parse(
      process.env.GOOGLE_SERVICE_ACCOUNT_JSON
    ) as ServiceAccountCredentials;
    if (!parsed.client_email || !parsed.private_key) {
      throw new Error("Invalid GOOGLE_SERVICE_ACCOUNT_JSON environment variable.");
    }
    return {
      ...parsed,
      private_key: parsed.private_key.replace(/\\n/g, "\n"),
    };
  }

  if (process.env.GOOGLE_CLIENT_EMAIL && process.env.GOOGLE_PRIVATE_KEY) {
    return {
      client_email: process.env.GOOGLE_CLIENT_EMAIL,
      private_key: process.env.GOOGLE_PRIVATE_KEY.replace(/\\n/g, "\n"),
    };
  }

  if (process.env.GOOGLE_CREDENTIALS_PATH) {
    const raw = await fs.readFile(process.env.GOOGLE_CREDENTIALS_PATH, "utf8");
    const parsed = JSON.parse(raw) as ServiceAccountCredentials;
    if (!parsed.client_email || !parsed.private_key) {
      throw new Error("Invalid Google service account credentials file.");
    }
    return parsed;
  }

  throw new Error(
    "Google service account credentials are not configured. Set GOOGLE_CLIENT_EMAIL and GOOGLE_PRIVATE_KEY (or GOOGLE_SERVICE_ACCOUNT_JSON) in your environment."
  );
}

async function getAccessToken(): Promise<string> {
  if (
    cachedToken &&
    Date.now() < cachedToken.expiresAt - TOKEN_TTL_BUFFER_MS
  ) {
    return cachedToken.accessToken;
  }

  const creds = await loadCredentials();
  const tokenUri = creds.token_uri || "https://oauth2.googleapis.com/token";
  const nowSec = Math.floor(Date.now() / 1000);

  const header = base64UrlEncode(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = base64UrlEncode(
    JSON.stringify({
      iss: creds.client_email,
      scope: SCOPES,
      aud: tokenUri,
      iat: nowSec,
      exp: nowSec + 3600,
    })
  );

  const unsignedJwt = `${header}.${payload}`;
  const signer = crypto.createSign("RSA-SHA256");
  signer.update(unsignedJwt);
  const signature = base64UrlEncode(signer.sign(creds.private_key));
  const assertion = `${unsignedJwt}.${signature}`;

  const res = await fetch(tokenUri, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }),
  });

  const data = await res.json();
  if (!res.ok || !data.access_token) {
    throw new Error(
      data?.error_description ||
        data?.error ||
        `Failed to obtain Google OAuth token (${res.status})`
    );
  }

  const expiresInMs = (Number(data.expires_in) || 3600) * 1000;
  cachedToken = {
    accessToken: data.access_token,
    expiresAt: Date.now() + expiresInMs,
  };

  return cachedToken.accessToken;
}

function formatRowsAsText(
  spreadsheetTitle: string,
  sheetTitle: string,
  rows: string[][]
): string {
  if (!rows || rows.length === 0) {
    return `Spreadsheet "${spreadsheetTitle}" (tab "${sheetTitle}") is currently empty.`;
  }

  const headers = rows[0].map((h, i) => (h?.trim() ? h.trim() : `Column_${i + 1}`));
  const dataRows = rows.slice(1);

  if (dataRows.length === 0) {
    return `Spreadsheet "${spreadsheetTitle}" (tab "${sheetTitle}") headers: ${headers.join(" | ")} (no data rows).`;
  }

  const lines = dataRows
    .filter((row) => row.some((cell) => String(cell ?? "").trim() !== ""))
    .map((row, idx) => {
      const pairs = headers.map(
        (header, colIdx) => `${header}: ${String(row[colIdx] ?? "").trim()}`
      );
      return `Row ${idx + 1}: ${pairs.join(" | ")}`;
    });

  return [
    `Spreadsheet: ${spreadsheetTitle}`,
    `Sheet Tab: ${sheetTitle}`,
    `Total Rows: ${lines.length}`,
    ...lines,
  ].join("\n");
}

export async function getGoogleSheetContext(): Promise<string> {
  if (cachedSheet && Date.now() - cachedSheet.fetchedAt < SHEET_CACHE_TTL_MS) {
    return cachedSheet.text;
  }

  const spreadsheetId = process.env.GOOGLE_SHEET_ID;
  if (!spreadsheetId) {
    throw new Error("GOOGLE_SHEET_ID is not configured.");
  }

  const targetGid = Number(process.env.GOOGLE_SHEET_GID ?? "0");
  const accessToken = await getAccessToken();

  const metaRes = await fetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}?fields=properties.title,sheets.properties(sheetId,title)`,
    {
      headers: { Authorization: `Bearer ${accessToken}` },
      cache: "no-store",
    }
  );
  const metaData = await metaRes.json();

  if (!metaRes.ok) {
    throw new Error(
      metaData?.error?.message ||
        `Failed to fetch Google Sheet metadata (${metaRes.status})`
    );
  }

  const spreadsheetTitle: string =
    metaData?.properties?.title || "Google Sheet";
  const sheets: Array<{ sheetId?: number; title?: string }> =
    Array.isArray(metaData?.sheets)
      ? metaData.sheets.map((s: { properties?: { sheetId?: number; title?: string } }) => s.properties ?? {})
      : [];

  const matchedSheet =
    sheets.find((s) => s.sheetId === targetGid) || sheets[0];

  if (!matchedSheet?.title) {
    throw new Error("No worksheet tabs found in the Google Spreadsheet.");
  }

  const range = encodeURIComponent(matchedSheet.title);
  const valuesRes = await fetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${range}`,
    {
      headers: { Authorization: `Bearer ${accessToken}` },
      cache: "no-store",
    }
  );
  const valuesData = await valuesRes.json();

  if (!valuesRes.ok) {
    throw new Error(
      valuesData?.error?.message ||
        `Failed to fetch Google Sheet values (${valuesRes.status})`
    );
  }

  const rows: string[][] = Array.isArray(valuesData?.values)
    ? valuesData.values
    : [];

  const formatted = formatRowsAsText(spreadsheetTitle, matchedSheet.title, rows);
  cachedSheet = {
    text: formatted,
    fetchedAt: Date.now(),
  };

  return formatted;
}

