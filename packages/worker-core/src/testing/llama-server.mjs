#!/usr/bin/env node
/**
 * A stand-in for llama-server: no model, the same HTTP answers. Formats follow llama.cpp 1.1.0
 * (`tools/server/server-task.cpp`, `server-context.cpp`). Any node runs it, wherever it is copied.
 *
 * It answers like the fake runtime: the word after "Repeat this word: ", else "I do not know", one
 * token per character. A prompt holding "[[think]]" gets a line of reasoning first. An emoji takes
 * two tokens, and like the real server it reports only the second.
 *
 * Switches (environment):
 *   STAND_IN_BOOT_MS         /health says 503 for this long, as while a model loads
 *   STAND_IN_TOKEN_MS        time per generated token
 *   STAND_IN_CRASH_ON=text   dies while it answers a prompt that holds `text`
 *   STAND_IN_FAIL_ON=text    answers HTTP 500 to a prompt that holds `text`
 *   STAND_IN_FAIL_ONCE=path  the two above happen once: the file at `path` records that it did
 *   STAND_IN_TEMPLATE=text   reports this chat template instead of its own
 *   STAND_IN_DEVICES=lines   what --list-devices reports
 *   STAND_IN_IGNORE_SIGTERM  set: only SIGKILL stops it
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs"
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
  process.stdout.write(`Available devices:\n${env.STAND_IN_DEVICES || "  (none)"}\n`)
  process.exit(0)
}
if (args.includes("-m")) {
  // Like the real one, it finds the other files of a split model by the first one's name.
  const [suffix, count = "1"] = /-00001-of-(\d{5})\.gguf$/.exec(flag("-m")) ?? []
  for (let i = 1; i <= Number(count); i++) {
    const file = suffix
      ? flag("-m").replace(suffix, `-${String(i).padStart(5, "0")}-of-${count}.gguf`)
      : flag("-m")
    if (existsSync(file) && readFileSync(file).subarray(0, 4).toString() === "GGUF") continue
    process.stderr.write("error loading model: not a GGUF file\n")
    process.exit(1)
  }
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

const failsOn = (text, prompt) => {
  if (!text || !prompt.includes(text)) return false
  const once = env.STAND_IN_FAIL_ONCE
  if (once && existsSync(once)) return false
  if (once) writeFileSync(once, "")
  return true
}

const complete = async (body, res) => {
  const prompt = body.messages.at(-1).content
  if (failsOn(env.STAND_IN_FAIL_ON, prompt))
    return reply(res, 500, failure(500, "server_error", "Compute error."))
  const promptTokens = render(body.messages).length
  if (promptTokens + 1 > Number(flag("-c") || 4096))
    return reply(res, 400, failure(400, "exceed_context_size_error", "request exceeds the context"))
  const answer = /^Repeat this word: (.+)$/m.exec(prompt)?.[1] ?? "I do not know"
  // Special tokens: they have ids but spell nothing.
  const [open, close, end] = [1, 2, 3].map((id) => ({ id, c: "" }))
  const spell = (text) =>
    [...text].flatMap((c) => {
      const token = { id: c.codePointAt(0), c }
      return c.length > 1 ? [null, token] : [token]
    })
  const thinks = prompt.includes("[[think]]")
  const thoughts = thinks ? [open, ...spell("Hmm."), close] : []
  const all = [...thoughts, ...spell(answer), end]
  const generated = all.slice(0, body.max_tokens)
  const textOf = (tokens) => tokens.map((t) => t?.c ?? "").join("")
  if (env.STAND_IN_TOKEN_MS) await sleep(Number(env.STAND_IN_TOKEN_MS) * generated.length)
  if (failsOn(env.STAND_IN_CRASH_ON, prompt)) process.abort()
  const content = textOf(generated.slice(thoughts.length))
  const reported = generated.filter((t) => t !== null).map((t) => entry(t.id, t.c))
  return reply(res, 200, {
    choices: [
      {
        finish_reason: generated.length === all.length ? "stop" : "length",
        index: 0,
        message: {
          role: "assistant",
          content,
          ...(thinks ? { reasoning_content: textOf(generated.slice(0, thoughts.length)) } : {}),
        },
        ...(body.logprobs ? { logprobs: { content: reported } } : {}),
      },
    ],
    created: 0,
    id: "chatcmpl-stand-in",
    model: body.model,
    object: "chat.completion",
    system_fingerprint: "b1-000000000",
    usage: {
      completion_tokens: generated.length,
      prompt_tokens: promptTokens,
      total_tokens: promptTokens + generated.length,
      prompt_tokens_details: { cached_tokens: 0 },
    },
    timings: {
      cache_n: 0,
      prompt_n: promptTokens,
      prompt_ms: promptTokens,
      prompt_per_token_ms: 1,
      prompt_per_second: 1000,
      predicted_n: generated.length,
      predicted_ms: generated.length * 20,
      predicted_per_token_ms: 20,
      predicted_per_second: 50,
    },
  })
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
