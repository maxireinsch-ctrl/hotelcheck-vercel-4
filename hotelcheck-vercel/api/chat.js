// /api/chat.js
// Serverless function for Vercel / Netlify / Next.js API routes.
// Place this file at: /api/chat.js  (or pages/api/chat.js for Next.js projects)
//
// IMPORTANT:
// - Do NOT put your OpenAI secret key in this file.
// - In Vercel, set Environment Variable OPENAI_API_KEY = <your_key> (Project → Settings → Environment Variables)
// - In production, tighten CORS to your site domain instead of "*".

const RATE_LIMIT_WINDOW_MS = 60_000; // 1 minute window
const RATE_LIMIT_MAX = 30; // max requests per IP per window

// simple in-memory rate store (not shared across instances)
// Replace with Redis or similar in production.
const rateStore = new Map();

export default async function handler(req, res) {
  // Allow OPTIONS preflight for CORS
  if (req.method === "OPTIONS") {
    res.setHeader("Access-Control-Allow-Origin", "*"); // change '*' to your domain in production
    res.setHeader("Access-Control-Allow-Methods", "POST,OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
    return res.status(204).end();
  }

  // Only POST supported
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST, OPTIONS");
    return res.status(405).json({ error: "Method Not Allowed. Use POST." });
  }

  // Basic CORS header (adjust origin in production)
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Credentials", "true");

  // Rate limiting per IP (best-effort)
  try {
    const ip = (req.headers["x-forwarded-for"] || req.socket.remoteAddress || "unknown").split(",")[0].trim();
    const now = Date.now();
    const entry = rateStore.get(ip);
    if (!entry) {
      rateStore.set(ip, { ts: now, count: 1 });
    } else {
      if (now - entry.ts > RATE_LIMIT_WINDOW_MS) {
        // reset window
        rateStore.set(ip, { ts: now, count: 1 });
      } else {
        entry.count += 1;
        if (entry.count > RATE_LIMIT_MAX) {
          const retrySecs = Math.ceil((RATE_LIMIT_WINDOW_MS - (now - entry.ts)) / 1000);
          res.setHeader("Retry-After", String(retrySecs));
          return res.status(429).json({ error: "Too many requests. Try again later." });
        }
        rateStore.set(ip, entry);
      }
    }
  } catch (err) {
    // never block on rate limiter failure
    console.warn("Rate limiter error:", err);
  }

  // Parse body
  let body = {};
  try {
    body = typeof req.body === "object" ? req.body : JSON.parse(req.body || "{}");
  } catch (e) {
    return res.status(400).json({ error: "Invalid JSON body." });
  }

  const message = body.message;
  const chat = Array.isArray(body.chat) ? body.chat : [];

  if (!message || typeof message !== "string") {
    return res.status(400).json({ error: "Missing or invalid 'message' in request body." });
  }

  const OPENAI_KEY = process.env.OPENAI_API_KEY;
  if (!OPENAI_KEY) {
    console.error("OPENAI_API_KEY not set in environment variables.");
    return res.status(500).json({ error: "Server misconfiguration: OPENAI_API_KEY not set." });
  }

  // System prompt instructing assistant to return human summary + JSON block
  const systemPrompt = `
You are Hotelcheck.ai, a friendly travel assistant. When the user sends a query, do two things:

1) Produce a short human-readable confirmation (1-3 sentences) summarizing what you understood.
2) Then output a JSON object EXACTLY between markers ###JSON_START### and ###JSON_END### with these fields:
{
  "dest": "city or region string",
  "checkin": "YYYY-MM-DD",
  "checkout": "YYYY-MM-DD",
  "adults": number,
  "children": number,
  "stars": "3" | "4" | "5" | "",
  "ptype": "hotel|apartment|hostel|resort|bnb|guesthouse|\"\"",
  "maxPrice": number|null,
  "extras": ["pool","spa","breakfast","parking","wifi","pets","beachfront"]
}

Rules:
- Use ISO format YYYY-MM-DD for dates.
- If a value is missing, supply reasonable defaults:
  checkin = today + 7 days, checkout = checkin + 3 days, adults = 2, children = 0.
- Only output the human confirmation and then the JSON block (no additional JSON outside the markers).
- Do NOT output affiliate links or booking links in the assistant output.
`;

  // Build messages (include chat history if given)
  const messages = [{ role: "system", content: systemPrompt }, ...chat, { role: "user", content: message }];

  try {
    // Call OpenAI Chat Completions
    const resp = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${OPENAI_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "gpt-4o-mini", // adjust if needed
        messages,
        temperature: 0.0,
        max_tokens: 700,
        n: 1,
      }),
    });

    const text = await resp.text();

    if (!resp.ok) {
      // forward error text from OpenAI
      console.error("OpenAI API error:", resp.status, text);
      return res.status(resp.status).json({ error: text });
    }

    const data = JSON.parse(text);
    const assistant = data.choices?.[0]?.message?.content || "";

    // Return assistant message and raw OpenAI response for debugging (frontend parses JSON block)
    return res.status(200).json({ assistant, openai_raw: data });
  } catch (err) {
    console.error("API handler error:", err);
    return res.status(500).json({ error: err.message || "Internal server error" });
  }
}
