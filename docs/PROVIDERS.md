# LLM providers: get a key in 2 minutes

The app runs without a key (template commentary, rule-based moderation, rule-based Ask). One key switches on LLM commentary, the Ask planner and polish, innings summaries and LLM moderation. Paste it into `.env` (copy `.env.example`) and check it:

```bash
npm run ai:smoke   # expect: RESULT: 3/3 probes passed (ping, commentary, moderation)
npm run dev        # then GET /api/ready -> ai.providers[].ok grows and available stays true
```

Everything below was checked against the live docs and unauthenticated probes on 2026-12-26 (source in brackets). Free tiers and model ids change monthly: when `ai:smoke` fails, read its `last error` line first. Providers are tried in the order Gemini, Groq, Cloudflare, OpenRouter, custom (`LLM_PROVIDERS=gemini,groq` overrides); with several keys the next one takes over while another is rate limited or down.

## Gemini (best first choice)

1. Key: https://aistudio.google.com/apikey. Keys created since 2026-05-28 are "auth keys" and can answer `401 UNAUTHENTICATED` for up to a minute after creation [aistudio.google.com/docs/api-key]: the router pauses Gemini 60 s after such a first rejection, then retries.
2. `.env`: `GEMINI_API_KEY=...` (`GOOGLE_API_KEY` also works).
3. Free tier: models priced "Free of charge" are `gemini-3.5-flash-lite`, `gemini-3.6-flash`, `gemini-helium` (also `gemini-3.8-flash`, `gemini-4-hydrogen`); `gemini-4-carbon` and `gemini-4-neon` are paid [aistudio.google.com/docs/pricing]. RPM/TPM/RPD are per project and only listed in the AI Studio dashboard (https://aistudio.google.com/rate-limit); RPD resets at midnight Pacific [docs/rate-limits]. `GEMINI_RPM=12` is a cautious guess: set the number the dashboard shows.
4. Default models: `gemini-3.5-flash-lite,gemini-3.6-flash,gemini-helium`. `gemini-3.1-flash-lite` is deprecated (shutdown 2027-05-07) and `gemini-flash-lite-latest` is no longer documented [docs/models, docs/deprecations].
5. Request: `POST https://generativelanguage.googleapis.com/v1beta/openai/chat/completions`, `Authorization: Bearer <key>`, `response_format: {type: "json_schema", json_schema: {name, schema}}` (no `strict` needed; `additionalProperties` optional; `minItems`/`maxItems` enforced), `reasoning_effort`, `max_tokens` [docs/openai, docs/structured-output].
6. Quirks:
   - A wrong or missing key is **HTTP 400 INVALID_ARGUMENT** ("Please pass a valid API key"), not 401, and error bodies are JSON arrays `[{"error":{...}}]`. `GET /v1beta/openai/models` is 404 without a key.
   - `reasoning_effort` takes minimal, low, medium, high (xhigh on some). We send `low`, valid on all three defaults. `minimal` is a 400 on `gemini-3.8-flash` and the Gemini 4 models except `gemini-helium`; `none` exists only for 2.5 models; it cannot be combined with `google.thinking_config` [docs/openai].
   - Thinking tokens count against the output limit; a small limit returns empty or cut-off text [docs/thinking]. We add `GEMINI_TOKEN_HEADROOM=1024` and the router raises the limit and retries when a reply was cut off.
   - 429 carries `RetryInfo.retryDelay` (e.g. `"34s"`): honoured. A per-day quota pauses Gemini 10 min; quota text `limit: 0` (model not free) moves to the next model. `temperature`/`top_p` are accepted but ignored by Gemini 3.5+ and 4 [docs/troubleshooting].
   - Free tier = "Unpaid Services": Google may use prompts and replies to improve its products and humans may read them [aistudio.google.com/docs/terms#unpaid-services]. Fan chat reaches Gemini only for moderation; `GEMINI_ALLOW_USER_TEXT=false` keeps it away.

## Groq

1. Key: https://console.groq.com/keys. `.env`: `GROQ_API_KEY=gsk_...`
2. Free tier: `openai/gpt-oss-20b`, `openai/gpt-oss-120b` (and `qwen/qwen3.8-27b`): **10 RPM, 100 RPD, 8K TPM, 200K TPD** [console.groq.com/docs/rate-limits]. `llama-3.1-8b-instant` and `llama-3.3-70b-versatile` are no longer in that table [docs/models]. Our `GROQ_RPM=9`.
3. Default models: `openai/gpt-oss-20b,openai/gpt-oss-120b,qwen/qwen3.8-27b`. Each has its own daily allowance: when one is spent the router moves to the next, and commentary stops at 40% left so Ask, moderation, catch-ups and summaries keep working. Probe: `POST https://api.groq.com/openai/v1/chat/completions` answers 401 `{"error":{"message":"Invalid API Key","type":"invalid_request_error","code":"invalid_api_key"}}`; `/models` also needs a key.
4. Quirks:
   - JSON: `json_object` by default; `json_schema` also works on these models (`GROQ_JSON_MODE=json_schema`; strict mode needs every field required and `additionalProperties:false`) [docs/structured-outputs]. `json_validate_failed` (one bad generation) is retried once without JSON mode.
   - `reasoning_effort` is low|medium|high on gpt-oss and qwen3.8 (we send `low`) [docs/reasoning]. `max_completion_tokens` replaces the deprecated `max_tokens`, defaults to 1024 and includes reasoning tokens: we send it with `GROQ_TOKEN_HEADROOM=512`.
   - 8K TPM is the tight limit (a commentary batch is about 2K tokens in, my estimate): 429 `retry-after` (seconds) and "Please try again in 3.75s" are honoured; the daily limits are why Groq is a fallback, not the primary.

## OpenRouter

1. Key: https://openrouter.ai/settings/keys. `.env`: `OPENROUTER_API_KEY=sk-or-...`. Free endpoints may log prompts and are not routed to unless the training toggle at https://openrouter.ai/settings/privacy is on [openrouter.ai/docs/faq]: switch it on, otherwise expect 404 "No endpoints found matching your data policy" (the router then walks the model list).
2. Free tier: `:free` models allow **20 RPM and 50 requests/day** (1000/day once you bought at least 10 credits, UTC day); a negative balance gives 402 even for free models [openrouter.ai/docs/api-reference/limits]. Our `OPENROUTER_RPM=15`.
3. Default models (present in the public list https://openrouter.ai/api/v1/models today, no key needed): `google/gemma-4-26b-a4b-it:free,google/gemma-4-31b-it:free,openrouter/free` (`openrouter/free` picks any free model). Both Gemma endpoints are served by Google AI Studio and list `response_format`, `max_tokens`, `temperature`, `reasoning` as supported (`/api/v1/models/<id>/endpoints`). Free ids churn: re-list before blaming the code.
4. Quirks:
   - `provider: {require_parameters: true}` (kept) routes only to endpoints that support every parameter we send, `response_format` included.
   - Headers: `HTTP-Referer` (from `PUBLIC_URL`), `X-OpenRouter-Title`, and `X-OpenRouter-App-Visibility: hidden` (the first new referer otherwise creates a public app listing) [docs/api-reference/overview].
   - Free-model 429s have no `Retry-After`, only `X-RateLimit-Reset` (epoch ms): honoured; daily caps pause it 10 min. Error body `{"error":{"code":429,"message":...,"metadata":{...}}}`; an upstream complaint sits in `error.metadata.raw`.
   - Reasoning models spend `max_tokens` thinking (finish_reason `length`): `OPENROUTER_TOKEN_HEADROOM=1024`. `OPENROUTER_ALLOW_USER_TEXT` defaults to false (no fan chat).

## Cloudflare Workers AI

1. Dashboard, Workers AI page: "Create a Workers AI API Token" (or a custom token with `Workers AI - Read` and `Workers AI - Edit`) and copy the Account ID [developers.cloudflare.com/workers-ai/get-started/rest-api]. `.env`: `CLOUDFLARE_API_TOKEN=...` and `CLOUDFLARE_ACCOUNT_ID=...` (both needed).
2. Free tier: **10,000 Neurons/day**; text generation 300 requests/min (models that need Workers Paid: 20/min) [workers-ai/platform/pricing, platform/limits]. `@cf/google/gemma-4-26b-a4b-it` costs 9,091 Neurons per M input and 27,273 per M output tokens, so roughly 25 Neurons for a commentary call (my estimate): a few hundred calls a day.
3. Default models: `@cf/google/gemma-4-26b-a4b-it,@cf/openai/gpt-oss-20b,@cf/meta/llama-3.3-70b-instruct-fp8-fast`. The old default `@cf/meta/llama-3.1-8b-instruct-fp8-fast` is no longer in the catalog (its model page is 404).
4. Quirks:
   - Base `https://api.cloudflare.com/client/v4/accounts/{id}/ai/v1` + `/chat/completions` [workers-ai/configuration/open-ai-compatibility]; a wrong token answers 401 `{"errors":[{"code":10000,"message":"Authentication error"}]}`.
   - JSON mode is documented for a few legacy models only, with its own shape (`json_schema` is the raw schema, no `name`/`schema` wrapper) and the error "JSON Mode couldn't be met" [workers-ai/features/json-mode]. Default `CLOUDFLARE_JSON_MODE=none`: the prompt asks for JSON and the router extracts it (a reply that arrives as an already parsed object is accepted too).
   - Error table [workers-ai/platform/errors]: 5007 no such model = HTTP 400, 5028 deprecated = **410**, 5035 needs Workers Paid = **403**, 5016 licence not accepted = 403 (all four skip to the next model, not a key alarm); 3036 daily allocation used = 429 (paused 10 min); 3040 capacity = 429.
   - `max_completion_tokens` (documented; `max_tokens` is deprecated) with `CLOUDFLARE_TOKEN_HEADROOM=512`.

## OpenAI, Ollama and other OpenAI-compatible servers

- OpenAI: `OPENAI_API_KEY=sk-...` (base `https://api.openai.com/v1`, no free tier). The default `gpt-4o-mini` is deprecated and shuts down **2027-01-14**, successor `gpt-6-luna` [developers.openai.com/api/docs/deprecations]: set `OPENAI_COMPAT_MODEL=gpt-6-luna`, `OPENAI_COMPAT_EXTRA_BODY={"reasoning_effort":"low"}` (none|low|medium|high|xhigh) and `OPENAI_COMPAT_TOKEN_HEADROOM=1024`. Newer models reject `max_tokens` and, when reasoning, `temperature`/`top_p` with HTTP 400: the router renames the field to `max_completion_tokens`, stops sending the rejected parameter and remembers both.
- Ollama: `OPENAI_COMPAT_BASE_URL=http://localhost:11434/v1`, `OPENAI_COMPAT_MODEL=gpt-oss:20b` after `ollama pull gpt-oss:20b`; no key (the header carries `Bearer none`). `response_format`, `max_tokens`, `max_completion_tokens` and `reasoning_effort` are supported, and the limit counts reasoning tokens [docs.ollama.com/api/openai-compatibility]. A missing model is a 404.
- Any other server (vLLM, LM Studio, LiteLLM): same variables; `OPENAI_COMPAT_JSON_MODE=none` if it rejects `response_format`.

## What the router fixes by itself

| The provider answers | The router |
|---|---|
| 400 naming `max_tokens` / `max_completion_tokens` | sends the other field from now on and retries |
| 400 "unsupported / unknown" naming `temperature`, `top_p`, `reasoning_effort` or an `*_EXTRA_BODY` key | stops sending it, retries at once |
| 400 about the system/developer role | folds the system prompt into the user message |
| 400 about `response_format` or the schema | JSON mode off for that provider, retries |
| empty or cut-off reply with `finish_reason: length` | retries with +1024, +2048, then +4096 tokens |
| 404, 410, 400 "model ... not found", 403 paid-plan or licence, 429 `limit: 0` | next model id (none left: provider paused 5 min) |
| 401, 403, Gemini 400 "API key" | provider paused 10 min (60 s for a first Gemini UNAUTHENTICATED) |
| 429 / 402 | waits `Retry-After`, `retryDelay`, "try again in 7.66s" or `X-RateLimit-Reset`; 30 s without a hint; daily quotas 10 min |
| 5xx, timeouts | three in a row open the breaker (45 s and more) |

Each fix is remembered and listed as `adaptations` in the router stats (`/api/ready` -> `ai.commentary.providers[].adaptations`), and logged once as a warning.

## Knobs (per provider prefix `GEMINI_`, `GROQ_`, `CLOUDFLARE_`, `OPENROUTER_`, `OPENAI_COMPAT_`)

`_MODEL` (comma list, in order), `_RPM`, `_CONCURRENCY`, `_JSON_MODE` (`json_schema|json_object|none`), `_EXTRA_BODY` (JSON merged into every request), `_ALLOW_USER_TEXT`, `_TOKEN_HEADROOM`, and `_BASE_URL` (all but Cloudflare, whose URL comes from the account id). Moderation waits `AI_MODERATION_TIMEOUT_MS` (3000) and falls back to the rules.

## No key yet: test through GitHub Copilot

`scripts/copilot-gateway.mjs` serves an OpenAI-compatible endpoint on 127.0.0.1 answered by your signed-in Copilot CLI. Local testing only: replies take about 6 s and spend Copilot credits (capped by `MAX_REQUESTS`, default 40). The commands are at the top of the file.
