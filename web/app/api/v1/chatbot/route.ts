import { NextRequest, NextResponse } from "next/server";
import { GoogleGenAI } from "@google/genai";
import { storeService } from "../../../../lib/server/store";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  httpOptions: {
    headers: {
      "User-Agent": "aistudio-build",
    },
  },
});

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const { messages, projectId } = body as {
      messages: Array<{ role: "user" | "assistant"; content: string }>;
      projectId?: string;
    };

    if (!messages || !Array.isArray(messages) || messages.length === 0) {
      return NextResponse.json({ error: "messages array is required" }, { status: 400 });
    }

    const projectList = storeService.listProjects();
    const activeProject = projectId ? storeService.listProjects().find((p) => p.id === projectId) : projectList[0];
    const rules = activeProject ? storeService.listRules(activeProject.id) : [];
    const recentAudits = activeProject ? storeService.listAudits(activeProject.id, 5) : [];

    const contextSummary = `Current Project: ${activeProject?.name ?? "Acme Commerce"} (ID: ${activeProject?.id ?? "none"})
Configured Audit Rules: ${rules.length} rules active.
Recent Audit Runs: ${recentAudits.length} runs.`;

    const systemInstruction = `You are Pageguard AI, an expert martech tag governance, consent enforcement, and user journey automation assistant.
You help users inspect tracking tags (GA4, Adobe, Meta, OneTrust), analyze consent leaks, audit tag health, and **create user journeys**.

Context:
${contextSummary}

When the user asks to create a journey (e.g. "Create a checkout test that goes to /checkout and checks for GA4 purchase event"), you should provide helpful advice and, if appropriate, include a JSON code block with tag "journey_spec" in your response like this:
\`\`\`json
{
  "action": "create_journey",
  "name": "Journey Name",
  "baseUrl": "https://shop.acme.example",
  "steps": [
    { "order": 1, "action": "navigate", "value": "/", "expect": { "status": 200, "tags": ["google-analytics-4", "onetrust"] } },
    { "order": 2, "action": "navigate", "value": "/checkout", "expect": { "status": 200, "events": ["purchase"] } }
  ]
}
\`\`\`
The application will detect this JSON block and offer an instant "Create Journey in Pageguard" button for the user!`;

    // Map conversation to @google/genai contents format
    // Using gemini-3.5-flash-lite as requested / reliable fast model
    const contents = messages.map((m) => ({
      role: m.role === "assistant" ? "model" : "user",
      parts: [{ text: m.content }],
    }));

    const response = await ai.models.generateContent({
      model: "gemini-3.5-flash-lite",
      contents,
      config: {
        systemInstruction,
      },
    });

    const reply = response.text || "I'm here to help with your tag governance and journey automation!";

    // Check if reply contains a journey creation JSON block
    let suggestedJourney: unknown = null;
    const jsonMatch = /```json\s*([\s\S]*?)\s*```/.exec(reply);
    if (jsonMatch) {
      try {
        const parsed = JSON.parse(jsonMatch[1]);
        if (parsed && parsed.action === "create_journey" && Array.isArray(parsed.steps)) {
          suggestedJourney = parsed;
        }
      } catch {
        /* invalid json in block */
      }
    }

    return NextResponse.json({
      reply,
      suggestedJourney,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
