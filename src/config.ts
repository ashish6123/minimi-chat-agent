try {
  process.loadEnvFile();
} catch {
  // no .env file: rely on the real environment
}

export const config = {
  geminiKey: process.env.GEMINI_API_KEY ?? '',
  model: process.env.GEMINI_MODEL || 'gemini-3.5-flash',
  // tried in order when the main model is rate-limited or overloaded (each has its own free quota)
  fallbackModels: (process.env.GEMINI_FALLBACK_MODELS ?? 'gemini-3.5-flash-lite,gemini-3.1-flash-lite')
    .split(',')
    .map((m) => m.trim())
    .filter(Boolean),
  tavilyKey: process.env.TAVILY_API_KEY ?? '',
  port: Number(process.env.PORT || 3000),
  dbPath: process.env.DB_PATH || 'data/agent.db',
};
