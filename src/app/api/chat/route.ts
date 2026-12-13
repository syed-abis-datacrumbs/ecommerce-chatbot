import { NextRequest, NextResponse } from "next/server";
import { getGoogleSheetContext } from "@/lib/googleSheets";

const GEMINI_MODEL = "gemini-3.8-flash";
const GEMINI_API_URL = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;

const SYSTEM_INSTRUCTION = `You are the SHOP.CO AI Shopping Assistant.
const BASE_SYSTEM_INSTRUCTION = `You are the SHOP.CO AI Shopping Assistant.
SHOP.CO is an online fashion and apparel store offering styles across Casual, Formal, Party, and Gym categories, including t-shirts, jeans, shirts, hoodies, and shorts.
Help customers with:
- Answering questions using the connected Google Sheet data below whenever relevant (products, prices, stock, sizes, or any records listed in the sheet)
- Product recommendations, outfit ideas, and style advice
- Sizing, fit, and care questions
- Navigating the store (New Arrivals, Top Selling, Shop page, Cart)
Keep responses concise, friendly, and helpful. Do not invent specific order statuses or personal account details.`;
Keep responses concise, friendly, and accurate. Only state facts from the connected Google Sheet when citing sheet data; do not invent rows or values that are not present.`;

type IncomingMessage = {
  role: "user" | "assistant";
  content: string;
};

export async function POST(req: NextRequest) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return NextResponse.json(
      { error: "GEMINI_API_KEY is not configured on the server." },
      { status: 500 }
    );
  }

  let body: { messages?: IncomingMessage[] };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json(
      { error: "Invalid JSON request body." },
      { status: 400 }
    );
  }

  const messages = Array.isArray(body.messages) ? body.messages : [];
  const validMessages = messages.filter(
    (m): m is IncomingMessage =>
      Boolean(m) &&
      (m.role === "user" || m.role === "assistant") &&
      typeof m.content === "string" &&
      m.content.trim().length > 0
  );

  if (validMessages.length === 0) {
    return NextResponse.json(
      { error: "At least one non-empty message is required." },
      { status: 400 }
    );
  }

  const contents = validMessages.map((msg) => ({
    role: msg.role === "assistant" ? "model" : "user",
    parts: [{ text: msg.content.trim() }],
  }));

  try {
    let sheetContext = "";
    try {
      sheetContext = await getGoogleSheetContext();
    } catch (sheetError) {
      console.error("Google Sheet fetch error:", sheetError);
    }

    const systemInstructionText = sheetContext
      ? `${BASE_SYSTEM_INSTRUCTION}\n\n--- CONNECTED GOOGLE SHEET DATA ---\n${sheetContext}`
      : BASE_SYSTEM_INSTRUCTION;

    const response = await fetch(GEMINI_API_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey,
      },
      body: JSON.stringify({
        systemInstruction: {
          parts: [{ text: SYSTEM_INSTRUCTION }],
          parts: [{ text: systemInstructionText }],
        },
        contents,
        generationConfig: {
          temperature: 0.7,
          maxOutputTokens: 1024,
          maxOutputTokens: 2048,
        },
      }),
    });

    const data = await response.json();

    if (!response.ok) {
      const message =
        data?.error?.message ||
        `Gemini API request failed with status ${response.status}`;
      return NextResponse.json({ error: message }, { status: response.status });
    }

    const parts = data?.candidates?.[0]?.content?.parts;
    const reply = Array.isArray(parts)
      ? parts
          .map((part: { text?: string }) => part?.text ?? "")
          .join("")
          .trim()
      : "";

    if (!reply) {
      return NextResponse.json(
        { error: "No response text was returned by the model." },
        { status: 502 }
      );
    }

    return NextResponse.json({ reply, model: GEMINI_MODEL });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Failed to reach Gemini API.";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

