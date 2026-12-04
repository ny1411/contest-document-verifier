import { env } from "@verifier/db";

export interface OllamaChatRequest {
  systemPrompt: string;
  userPrompt: string;
  jsonSchema: Record<string, unknown>;
  model?: string;
}

export interface OllamaChatResponse {
  rawContent: string;
  model: string;
}

interface OllamaApiResponse {
  model?: string;
  message?: {
    role?: string;
    content?: string;
  };
  error?: string;
}

export async function callOllamaStructured(
  req: OllamaChatRequest
): Promise<OllamaChatResponse> {
  const model = req.model ?? env.OLLAMA_MODEL;
  const endpoint = `${env.OLLAMA_BASE_URL.replace(/\/+$/, "")}/api/chat`;

  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    signal: AbortSignal.timeout(env.OLLAMA_TIMEOUT_MS),
    body: JSON.stringify({
      model,
      stream: false,
      options: {
        temperature: 0
      },
      format: req.jsonSchema,
      messages: [
        { role: "system", content: req.systemPrompt },
        { role: "user", content: req.userPrompt }
      ]
    })
  });

  if (!response.ok) {
    const bodyText = await response.text().catch(() => "");
    throw new Error(`Ollama HTTP ${response.status}: ${bodyText || response.statusText}`);
  }

  const data = (await response.json()) as OllamaApiResponse;
  if (data.error) {
    throw new Error(`Ollama API error: ${data.error}`);
  }

  const content = data.message?.content;
  if (!content || content.trim().length === 0) {
    throw new Error("Ollama returned an empty message content");
  }

  return {
    rawContent: content,
    model: data.model ?? model
  };
}

export async function checkOllamaHealth(): Promise<{ ok: boolean; modelLoaded: boolean }> {
  try {
    const endpoint = `${env.OLLAMA_BASE_URL.replace(/\/+$/, "")}/api/tags`;
    const res = await fetch(endpoint, { signal: AbortSignal.timeout(3000) });
    if (!res.ok) return { ok: false, modelLoaded: false };
    const data = (await res.json()) as { models?: Array<{ name?: string; model?: string }> };
    const modelLoaded = Boolean(
      data.models?.some((m) => m.name === env.OLLAMA_MODEL || m.model === env.OLLAMA_MODEL)
    );
    return { ok: true, modelLoaded };
  } catch {
    return { ok: false, modelLoaded: false };
  }
}
