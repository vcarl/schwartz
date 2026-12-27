#!/usr/bin/env node
/**
 * A stand-in for llama-server: no model, the same HTTP answers. Formats follow llama.cpp 1.1.0
 * (`tools/server/server-task.cpp`, `server-context.cpp`). Any node runs it, wherever it is copied.
 *
 * It answers like the fake runtime: the word after "Repeat this word: ", else "I do not know", one
 * token per character. A prompt holding "[[think]]" gets a line of reasoning first.
 *
 * Switches (environment):
 *   STAND_IN_BOOT_MS         /health says 503 for this long, as while a model loads
 *   STAND_IN_TOKEN_MS        time per generated token
 *   STAND_IN_CRASH_ON=text   dies in the middle of the answer to a prompt that holds `text`
 *   STAND_IN_TEMPLATE=text   reports this chat template instead of its own
 *   STAND_IN_IGNORE_SIGTERM  set: only SIGKILL stops it
 */
import { readFileSync } from "node:fs"
import { createServer } from "node:http"
import { setTimeout as sleep } from "node:timers/promises"

const env = process.env
const args = process.argv.slice(2)
const flag = (name) => args[args.indexOf(name) + 1]

if (args.includes("--version")) {
  process.stderr.write("version: 0.0.0-stand-in (build 1, commit 000000000)\n")
  process.exit(0)
}
if (args.includes("--list-devices")) {
  process.stdout.write("Available devices:\n  (none)\n")
  process.exit(0)
}
if (args.includes("-m") && readFileSync(flag("-m")).subarray(0, 4).toString() !== "GGUF") {
  process.stderr.write("error loading model: not a GGUF file\n")
  process.exit(1)
}

const TEMPLATE = "{% for m in messages %}<|{{ m.role }}|>{{ m.content }}\n{% endfor %}<|assistant|>"
const template = env.STAND_IN_TEMPLATE || TEMPLATE
const readyAt = Date.now() + Number(env.STAND_IN_BOOT_MS || 0)
if (env.STAND_IN_IGNORE_SIGTERM) process.on("SIGTERM", () => {})

const render = (messages) =>
  `${messages.map((m) => `<|${m.role}|>${m.content}\n`).join("")}<|assistant|>`
const failure = (code, type, message) => ({ error: { code, message, type } })
const bytesOf = (text) => [...Buffer.from(text)]
const entry = (id, text) => ({
  id,
  token: text,
  bytes: bytesOf(text),
  logprob: -0.25,
  top_logprobs: [
    { id, token: text, bytes: bytesOf(text), logprob: -0.25 },
    { id: id + 1, token: "?", bytes: bytesOf("?"), logprob: -2.5 },
  ],
})

const reply = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" })
  res.end(JSON.stringify(body))
}

const complete = async (body, res) => {
  const prompt = body.messages.at(-1).content
  const promptTokens = render(body.messages).length
  if (promptTokens + 1 > Number(flag("-c") || 4096))
    return reply(res, 400, failure(400, "exceed_context_size_error", "request exceeds the context"))
  const answer = /^Repeat this word: (.+)$/m.exec(prompt)?.[1] ?? "I do not know"
  // The tags are tokens too, but the server strips their text and so never reports them.
  const thoughts = prompt.includes("[[think]]") ? [null, ..."Hmm.", null] : []
  const all = [
    ...thoughts.map((c) => ({ kind: "reasoning_content", c })),
    ...[...answer].map((c) => ({ kind: "content", c })),
  ]
  const generated = all.slice(0, body.max_tokens)
  const stopped = generated.length === all.length && generated.length < body.max_tokens
  // The end-of-turn token counts as generated, and is not reported either.
  const completionTokens = generated.length + (stopped ? 1 : 0)
  const usage = {
    completion_tokens: completionTokens,
    prompt_tokens: promptTokens,
    total_tokens: promptTokens + completionTokens,
    prompt_tokens_details: { cached_tokens: 0 },
  }
  const timings = {
    cache_n: 0,
    prompt_n: promptTokens,
    prompt_ms: promptTokens,
    prompt_per_second: 1000,
    predicted_n: completionTokens,
    predicted_ms: completionTokens * 20,
    predicted_per_second: 50,
  }
  const finish = stopped ? "stop" : "length"
  if (!body.stream)
    return reply(res, 200, {
      object: "chat.completion",
      model: body.model,
      choices: [
        { index: 0, finish_reason: finish, message: { role: "assistant", content: answer } },
      ],
      usage,
      timings,
    })

  res.writeHead(200, { "content-type": "text/event-stream" })
  const send = (choices, extra = {}) =>
    res.write(
      `data: ${JSON.stringify({
        choices,
        created: 0,
        id: "chatcmpl-stand-in",
        model: body.model,
        object: "chat.completion.chunk",
        ...extra,
      })}\n\n`,
    )
  const delta = (d, logprobs = {}) => [{ finish_reason: null, index: 0, delta: d, ...logprobs }]
  send(delta({ role: "assistant", content: null }))
  for (const [i, { kind, c }] of generated.entries()) {
    if (env.STAND_IN_CRASH_ON && prompt.includes(env.STAND_IN_CRASH_ON) && i === 2) process.abort()
    if (env.STAND_IN_TOKEN_MS) await sleep(Number(env.STAND_IN_TOKEN_MS))
    if (c !== null)
      send(delta({ [kind]: c }, { logprobs: { content: [entry(c.codePointAt(0), c)] } }))
    else await sleep(0)
  }
  send([{ finish_reason: finish, index: 0, delta: {} }])
  send([], { usage, timings })
  res.end("data: [DONE]\n\n")
}

createServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  if (Date.now() < readyAt)
    return reply(res, 503, failure(503, "unavailable_error", "Loading model"))
  const body = req.method === "POST" ? JSON.parse(Buffer.concat(chunks).toString()) : {}
  switch (`${req.method} ${req.url}`) {
    case "GET /health":
      return reply(res, 200, { status: "ok" })
    case "GET /v1/models":
      return reply(res, 200, { object: "list", data: [{ id: "stand-in", object: "model" }] })
    case "GET /props":
      return reply(res, 200, {
        default_generation_settings: { params: {}, n_ctx: Number(flag("-c") || 4096) },
        total_slots: 1,
        model_path: flag("-m"),
        chat_template: template,
      })
    case "POST /apply-template":
      return reply(res, 200, { prompt: render(body.messages) })
    case "POST /v1/chat/completions":
      return complete(body, res)
    default:
      return reply(res, 404, failure(404, "not_found_error", "File Not Found"))
  }
}).listen(Number(flag("--port") || 0), "127.0.0.1")
