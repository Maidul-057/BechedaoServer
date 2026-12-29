import { ApiError, GoogleGenAI, type Content, type GenerateContentConfig } from "@google/genai";
import { z } from "zod";
import { collections } from "../../config/db.js";
import { env } from "../../config/env.js";
import { AppError } from "../../utils/errors.js";
import { CONDITIONS, SORTS } from "../listings/listings.schema.js";
import { browseListings, type ListingRow } from "../listings/listings.service.js";
import { searchTool, systemInstruction } from "./assistant.prompt.js";

// The "-latest" model names exist only in v1beta, and the SDK uses v1 unless told otherwise.
const gemini = env.GEMINI_API_KEY ? new GoogleGenAI({ apiKey: env.GEMINI_API_KEY, httpOptions: { apiVersion: "v1beta" } }) : null;
const MAX_ROUNDS = 4;
const TIMEOUT_MS = 20_000;

export interface ChatMessage {
  role: "user" | "assistant";
  text: string;
}

// The model's arguments are untrusted input. A bad value is ignored rather than failing the chat.
const searchArgs = z.object({
  query: z.string().max(100).optional().catch(undefined),
  category: z.string().optional().catch(undefined),
  condition: z.array(z.enum(CONDITIONS)).nonempty().optional().catch(undefined),
  minPrice: z.number().min(0).optional().catch(undefined),
  maxPrice: z.number().min(0).optional().catch(undefined),
  location: z.string().max(80).optional().catch(undefined),
  sort: z.enum(SORTS).optional().catch(undefined),
});

export async function chat(messages: ChatMessage[]): Promise<{ reply: string; listings: ListingRow[] }> {
  if (!gemini) throw new AppError(503, "The assistant is not set up on this server yet.");

  const categories = await collections.categories.find({ isActive: true }).toArray();
  const found = new Map<string, ListingRow>();

  async function runSearch(raw: unknown) {
    const args = searchArgs.parse(raw ?? {});
    const category = categories.find((item) => item.name.toLowerCase() === args.category?.toLowerCase());
    const page = await browseListings({
      search: args.query,
      category: category?._id,
      condition: args.condition,
      minPrice: args.minPrice,
      maxPrice: args.maxPrice,
      location: args.location,
      sort: args.sort ?? "newest",
      page: 1,
      limit: 6,
    });
    for (const item of page.items) found.set(item._id.toString(), item);
    // Only public listing facts leave the server. No seller contact details, no ids of people.
    return {
      totalMatches: page.total,
      listings: page.items.map((item) => ({
        id: item._id.toString(),
        title: item.title,
        price: item.price,
        condition: item.condition,
        category: item.category?.name,
        location: item.location,
        description: item.description.slice(0, 240),
      })),
    };
  }

  const contents: Content[] = messages.map((message) => ({
    role: message.role === "user" ? "user" : "model",
    parts: [{ text: message.text }],
  }));

  const config = {
    systemInstruction: systemInstruction(categories.map((item) => item.name)),
    tools: [{ functionDeclarations: [searchTool] }],
  };
  // Models still worth trying. One that fails is dropped for the rest of this answer.
  const models = [...new Set([env.GEMINI_MODEL, env.GEMINI_FALLBACK_MODEL])];

  try {
    for (let round = 0; round < MAX_ROUNDS; round++) {
      const response = await generate(gemini, models, contents, config);

      const calls = response.functionCalls ?? [];
      if (calls.length === 0) {
        const text = response.text?.trim();
        if (!text) break;
        return attachListings(text, found);
      }

      const modelTurn = response.candidates?.[0]?.content;
      if (modelTurn) contents.push(modelTurn);
      const results = await Promise.all(
        calls.map(async (call) => ({
          functionResponse: {
            id: call.id,
            name: call.name,
            response: call.name === searchTool.name ? await runSearch(call.args) : { error: "Unknown tool" },
          },
        })),
      );
      contents.push({ role: "user", parts: results });
    }
  } catch (error) {
    if (error instanceof AppError) throw error;
    console.error("Gemini request failed", error);
    if (error instanceof ApiError && error.status === 429) {
      throw new AppError(503, "The assistant is busy right now. Please try again in a minute.");
    }
    throw new AppError(502, "The assistant could not answer just now. Please try again.");
  }
  throw new AppError(502, "The assistant could not finish that answer. Try asking in a different way.");
}

/** Google's models are sometimes overloaded or out of quota, so a second one stands by. */
async function generate(client: GoogleGenAI, models: string[], contents: Content[], config: GenerateContentConfig) {
  for (;;) {
    try {
      return await client.models.generateContent({
        model: models[0]!,
        contents,
        config: { ...config, abortSignal: AbortSignal.timeout(TIMEOUT_MS) },
      });
    } catch (error) {
      // A rejected request would fail on any model. Only limits, outages and timeouts are worth another try.
      const isRejected = error instanceof ApiError && error.status < 500 && error.status !== 429;
      if (isRejected || models.length === 1) throw error;
      console.warn(`Gemini model ${models[0]} failed, trying ${models[1]}`);
      models.shift();
    }
  }
}

/**
 * Product cards are built from our own search results, never from what the model wrote.
 * An id the search did not return is simply dropped.
 */
export function attachListings(text: string, found: Map<string, ListingRow>) {
  const ids = [...text.matchAll(/\[\[([0-9a-f]{24})\]\]/gi)].map((match) => match[1]!.toLowerCase());
  const listings = [...new Set(ids)].flatMap((id) => found.get(id) ?? []).slice(0, 4);
  const reply = text
    .replace(/[ \t]*\[\[[^\]]*\]\]/g, "")
    .replace(/\*\*/g, "")
    .trim();
  return { reply, listings };
}
