#!/usr/bin/env node
/**
 * Anthropic-to-OpenAI Proxy for Local LLM (MLX LM)
 *
 * Translates Anthropic Messages API format to OpenAI Chat Completions format
 * so that claude-code can run against a local MLX LM server.
 *
 * Usage:
 *   node proxy.js [--port 8899] [--llm-url http://localhost:8080] [--model <model-name>]
 *
 * Environment variables (override CLI args):
 *   LOCAL_PROXY_PORT       - Port for this proxy to listen on (default: 8899)
 *   LOCAL_LLM_URL          - Base URL of the local OpenAI-compatible LLM (default: http://localhost:8080)
 *   LOCAL_LLM_MODEL        - Model name to pass to the LLM (default: use the model from the request)
 *   LOCAL_LLM_MAX_TOKENS   - Override max tokens for all requests
 *   LOCAL_LLM_API_KEY      - API key for the LLM server (default: 'local')
 */

'use strict'

const http = require('http')
const https = require('https')
const { URL } = require('url')

// --- Config ---
const args = process.argv.slice(2)
function getArg(flag, def) {
  const idx = args.indexOf(flag)
  return idx !== -1 ? args[idx + 1] : def
}

const PROXY_PORT = parseInt(process.env.LOCAL_PROXY_PORT || getArg('--port', '8899'), 10)
const LLM_BASE_URL = process.env.LOCAL_LLM_URL || getArg('--llm-url', 'http://localhost:8080')
const MODEL_OVERRIDE = process.env.LOCAL_LLM_MODEL || getArg('--model', '')
const MAX_TOKENS_OVERRIDE = process.env.LOCAL_LLM_MAX_TOKENS ? parseInt(process.env.LOCAL_LLM_MAX_TOKENS, 10) : null
const LLM_API_KEY = process.env.LOCAL_LLM_API_KEY || getArg('--llm-api-key', 'local')

console.error(`[proxy] Starting Anthropic→OpenAI proxy on port ${PROXY_PORT}`)
console.error(`[proxy] Forwarding to LLM at ${LLM_BASE_URL}`)
if (MODEL_OVERRIDE) console.error(`[proxy] Model override: ${MODEL_OVERRIDE}`)

// --- Message translation helpers ---

/**
 * Convert Anthropic content (string or block array) to OpenAI content string.
 */
function anthropicContentToOAI(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''

  const parts = []
  for (const block of content) {
    if (block.type === 'text') {
      parts.push(block.text || '')
    } else if (block.type === 'image') {
      // OpenAI vision format
      if (block.source?.type === 'base64') {
        parts.push({
          type: 'image_url',
          image_url: { url: `data:${block.source.media_type};base64,${block.source.data}` },
        })
      }
    } else if (block.type === 'document') {
      // Flatten document text
      if (block.source?.text) parts.push(block.source.text)
    }
    // tool_use and tool_result are handled separately
  }

  // If only text parts, return string
  if (parts.every(p => typeof p === 'string')) return parts.join('')
  // Mixed: return array (vision)
  return parts.length === 1 ? parts[0] : parts
}

/**
 * Convert Anthropic messages array to OpenAI messages array.
 * Handles tool_use (assistant) and tool_result (user) blocks.
 */
function anthropicMessagesToOAI(messages) {
  const oaiMessages = []

  for (const msg of messages) {
    const { role, content } = msg

    if (role === 'user') {
      // Check if content contains tool_result blocks
      if (Array.isArray(content)) {
        const toolResults = content.filter(b => b.type === 'tool_result')
        const textBlocks = content.filter(b => b.type !== 'tool_result')

        // Emit tool result messages first
        for (const tr of toolResults) {
          const resultContent = Array.isArray(tr.content)
            ? tr.content.map(b => (b.type === 'text' ? b.text : JSON.stringify(b))).join('\n')
            : typeof tr.content === 'string'
            ? tr.content
            : ''
          oaiMessages.push({
            role: 'tool',
            tool_call_id: tr.tool_use_id,
            content: resultContent,
          })
        }

        // Emit remaining text as user message
        if (textBlocks.length > 0) {
          oaiMessages.push({
            role: 'user',
            content: anthropicContentToOAI(textBlocks),
          })
        }
      } else {
        oaiMessages.push({ role: 'user', content: anthropicContentToOAI(content) })
      }
    } else if (role === 'assistant') {
      if (Array.isArray(content)) {
        const textBlocks = content.filter(b => b.type === 'text')
        const toolUseBlocks = content.filter(b => b.type === 'tool_use')

        const oaiMsg = { role: 'assistant' }

        const textContent = textBlocks.map(b => b.text || '').join('')
        if (textContent) oaiMsg.content = textContent
        else oaiMsg.content = null

        if (toolUseBlocks.length > 0) {
          oaiMsg.tool_calls = toolUseBlocks.map(tu => ({
            id: tu.id,
            type: 'function',
            function: {
              name: tu.name,
              arguments: typeof tu.input === 'string' ? tu.input : JSON.stringify(tu.input || {}),
            },
          }))
        }

        oaiMessages.push(oaiMsg)
      } else {
        oaiMessages.push({ role: 'assistant', content: anthropicContentToOAI(content) })
      }
    }
  }

  return oaiMessages
}

/**
 * Convert Anthropic tools array to OpenAI tools array.
 */
function anthropicToolsToOAI(tools) {
  if (!tools || !Array.isArray(tools)) return undefined
  return tools.map(tool => ({
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description || '',
      parameters: tool.input_schema || { type: 'object', properties: {} },
    },
  }))
}

/**
 * Convert an Anthropic request body to OpenAI request body.
 */
function anthropicToOAI(body) {
  const oaiBody = {
    model: MODEL_OVERRIDE || body.model || 'local-model',
    max_tokens: MAX_TOKENS_OVERRIDE || body.max_tokens || 4096,
    stream: body.stream || false,
  }

  // Build messages
  const messages = []

  // System prompt
  if (body.system) {
    const systemText = typeof body.system === 'string'
      ? body.system
      : Array.isArray(body.system)
        ? body.system.filter(b => b.type === 'text').map(b => b.text).join('\n')
        : ''
    if (systemText) messages.push({ role: 'system', content: systemText })
  }

  // Conversation messages
  if (body.messages) {
    messages.push(...anthropicMessagesToOAI(body.messages))
  }

  oaiBody.messages = messages

  // Tools
  const oaiTools = anthropicToolsToOAI(body.tools)
  if (oaiTools && oaiTools.length > 0) {
    oaiBody.tools = oaiTools
  }

  // Tool choice
  if (body.tool_choice) {
    if (body.tool_choice.type === 'auto') {
      oaiBody.tool_choice = 'auto'
    } else if (body.tool_choice.type === 'any') {
      oaiBody.tool_choice = 'required'
    } else if (body.tool_choice.type === 'tool') {
      oaiBody.tool_choice = { type: 'function', function: { name: body.tool_choice.name } }
    } else if (body.tool_choice.type === 'none') {
      oaiBody.tool_choice = 'none'
    }
  }

  // Temperature
  if (body.temperature !== undefined) oaiBody.temperature = body.temperature

  // Top-p
  if (body.top_p !== undefined) oaiBody.top_p = body.top_p

  // Stop sequences
  if (body.stop_sequences && body.stop_sequences.length > 0) {
    oaiBody.stop = body.stop_sequences.slice(0, 4) // OpenAI allows max 4
  }

  return oaiBody
}

// --- Streaming response translation ---

let messageIdCounter = 0
function generateMsgId() {
  return `msg_${Date.now()}_${++messageIdCounter}`
}

/**
 * Build Anthropic SSE event string.
 */
function sseEvent(eventType, data) {
  return `event: ${eventType}\ndata: ${JSON.stringify(data)}\n\n`
}

/**
 * Translate a stream of OpenAI SSE chunks to Anthropic SSE format.
 * Calls onChunk(str) for each Anthropic SSE chunk to write.
 */
function translateOAIStreamToAnthropic(oaiStream, msgId, modelName, onChunk, onEnd, onError) {
  let buffer = ''
  let inputTokens = 0
  let outputTokens = 0

  // State for tracking tool calls across chunks
  const toolCallStates = {} // index -> { id, name, arguments }
  let contentBlockIndex = 0
  let textBlockStarted = false
  let activeToolCallIndex = -1

  // Emit message_start
  onChunk(sseEvent('message_start', {
    type: 'message_start',
    message: {
      id: msgId,
      type: 'message',
      role: 'assistant',
      content: [],
      model: modelName,
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 0, output_tokens: 1 },
    },
  }))

  onChunk(sseEvent('ping', { type: 'ping' }))

  oaiStream.on('data', chunk => {
    buffer += chunk.toString()
    const lines = buffer.split('\n')
    buffer = lines.pop() // keep incomplete line

    for (const line of lines) {
      if (!line.startsWith('data:')) continue
      const raw = line.slice(5).trim()
      if (raw === '[DONE]') {
        // Close any open text block
        if (textBlockStarted) {
          onChunk(sseEvent('content_block_stop', { type: 'content_block_stop', index: contentBlockIndex - 1 }))
          textBlockStarted = false
        }
        // Close any open tool call blocks
        for (const [idx] of Object.entries(toolCallStates)) {
          if (toolCallStates[idx]._blockOpen) {
            onChunk(sseEvent('content_block_stop', { type: 'content_block_stop', index: parseInt(idx) + contentBlockIndex }))
          }
        }
        continue
      }

      let parsed
      try { parsed = JSON.parse(raw) } catch { continue }

      const choice = parsed.choices?.[0]
      if (!choice) continue

      const delta = choice.delta || {}

      // Track usage if present
      if (parsed.usage) {
        inputTokens = parsed.usage.prompt_tokens || inputTokens
        outputTokens = parsed.usage.completion_tokens || outputTokens
      }

      // Handle text content
      if (typeof delta.content === 'string' && delta.content !== '') {
        if (!textBlockStarted) {
          onChunk(sseEvent('content_block_start', {
            type: 'content_block_start',
            index: contentBlockIndex,
            content_block: { type: 'text', text: '' },
          }))
          textBlockStarted = true
        }
        onChunk(sseEvent('content_block_delta', {
          type: 'content_block_delta',
          index: contentBlockIndex,
          delta: { type: 'text_delta', text: delta.content },
        }))
        outputTokens++
      }

      // Handle tool calls
      if (delta.tool_calls) {
        for (const tc of delta.tool_calls) {
          const tcIdx = tc.index ?? 0

          if (!toolCallStates[tcIdx]) {
            // Close text block if open
            if (textBlockStarted) {
              onChunk(sseEvent('content_block_stop', { type: 'content_block_stop', index: contentBlockIndex }))
              contentBlockIndex++
              textBlockStarted = false
            }

            toolCallStates[tcIdx] = {
              id: tc.id || `toolu_${Date.now()}_${tcIdx}`,
              name: tc.function?.name || '',
              arguments: '',
              blockIndex: contentBlockIndex,
              _blockOpen: true,
            }
            contentBlockIndex++

            onChunk(sseEvent('content_block_start', {
              type: 'content_block_start',
              index: toolCallStates[tcIdx].blockIndex,
              content_block: {
                type: 'tool_use',
                id: toolCallStates[tcIdx].id,
                name: toolCallStates[tcIdx].name,
                input: {},
              },
            }))
          }

          const state = toolCallStates[tcIdx]

          // Update name if provided later
          if (tc.function?.name) state.name = tc.function.name

          // Accumulate arguments
          if (tc.function?.arguments) {
            state.arguments += tc.function.arguments
            onChunk(sseEvent('content_block_delta', {
              type: 'content_block_delta',
              index: state.blockIndex,
              delta: { type: 'input_json_delta', partial_json: tc.function.arguments },
            }))
          }
        }
      }

      // Handle finish_reason
      if (choice.finish_reason) {
        // Close text block if open
        if (textBlockStarted) {
          onChunk(sseEvent('content_block_stop', { type: 'content_block_stop', index: contentBlockIndex - 1 }))
          textBlockStarted = false
        }

        // Close tool call blocks
        for (const [, state] of Object.entries(toolCallStates)) {
          if (state._blockOpen) {
            onChunk(sseEvent('content_block_stop', { type: 'content_block_stop', index: state.blockIndex }))
            state._blockOpen = false
          }
        }

        const stopReason = choice.finish_reason === 'tool_calls' ? 'tool_use'
          : choice.finish_reason === 'length' ? 'max_tokens'
          : 'end_turn'

        onChunk(sseEvent('message_delta', {
          type: 'message_delta',
          delta: { stop_reason: stopReason, stop_sequence: null },
          usage: { output_tokens: outputTokens || 10 },
        }))

        onChunk(sseEvent('message_stop', { type: 'message_stop' }))
      }
    }
  })

  oaiStream.on('end', () => {
    // Ensure we always close with message_stop
    onChunk(sseEvent('message_stop', { type: 'message_stop' }))
    onEnd()
  })

  oaiStream.on('error', err => {
    onError(err)
  })
}

/**
 * Translate a non-streaming OpenAI response to Anthropic response.
 */
function oaiToAnthropicResponse(oaiResp, msgId, modelName) {
  const choice = oaiResp.choices?.[0] || {}
  const message = choice.message || {}

  const content = []

  if (message.content) {
    content.push({ type: 'text', text: message.content })
  }

  if (message.tool_calls) {
    for (const tc of message.tool_calls) {
      let input = {}
      try { input = JSON.parse(tc.function.arguments || '{}') } catch {}
      content.push({
        type: 'tool_use',
        id: tc.id,
        name: tc.function.name,
        input,
      })
    }
  }

  const stopReason = choice.finish_reason === 'tool_calls' ? 'tool_use'
    : choice.finish_reason === 'length' ? 'max_tokens'
    : 'end_turn'

  return {
    id: msgId,
    type: 'message',
    role: 'assistant',
    content,
    model: modelName,
    stop_reason: stopReason,
    stop_sequence: null,
    usage: {
      input_tokens: oaiResp.usage?.prompt_tokens || 0,
      output_tokens: oaiResp.usage?.completion_tokens || 0,
    },
  }
}

// --- HTTP helpers ---

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function proxyRequest(method, url, headers, body) {
  return new Promise((resolve, reject) => {
    const parsedUrl = new URL(url)
    const isHttps = parsedUrl.protocol === 'https:'
    const lib = isHttps ? https : http

    const options = {
      hostname: parsedUrl.hostname,
      port: parsedUrl.port || (isHttps ? 443 : 80),
      path: parsedUrl.pathname + (parsedUrl.search || ''),
      method,
      headers,
    }

    const req = lib.request(options, res => resolve(res))
    req.on('error', reject)
    if (body) req.write(body)
    req.end()
  })
}

// --- Request handler ---

async function handleRequest(req, res) {
  const url = req.url || '/'
  const method = req.method || 'GET'

  // Health check
  if (url === '/health' || url === '/') {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ status: 'ok', proxy: 'anthropic-to-openai' }))
    return
  }

  // Token counting endpoint — return a plausible count
  if (url === '/v1/messages/count_tokens') {
    let body = {}
    try { body = JSON.parse(await readBody(req)) } catch {}
    const approxTokens = Math.ceil(JSON.stringify(body).length / 4)
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ input_tokens: approxTokens }))
    return
  }

  // Models list
  if (url === '/v1/models') {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({
      data: [{ id: MODEL_OVERRIDE || 'local-model', object: 'model', created: 0, owned_by: 'local' }],
      object: 'list',
    }))
    return
  }

  // Main messages endpoint
  if (url !== '/v1/messages') {
    res.writeHead(404, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: { message: `Unknown endpoint: ${url}`, type: 'not_found' } }))
    return
  }

  if (method !== 'POST') {
    res.writeHead(405, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: { message: 'Method not allowed', type: 'invalid_request_error' } }))
    return
  }

  let anthropicBody
  try {
    const rawBody = await readBody(req)
    anthropicBody = JSON.parse(rawBody)
  } catch (e) {
    res.writeHead(400, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: { message: 'Invalid JSON body', type: 'invalid_request_error' } }))
    return
  }

  const isStreaming = anthropicBody.stream === true
  const msgId = generateMsgId()
  const modelName = MODEL_OVERRIDE || anthropicBody.model || 'local-model'

  // Translate to OpenAI format
  let oaiBody
  try {
    oaiBody = anthropicToOAI(anthropicBody)
  } catch (e) {
    console.error('[proxy] Error translating request:', e)
    res.writeHead(500, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: { message: 'Request translation failed', type: 'api_error' } }))
    return
  }

  const oaiBodyStr = JSON.stringify(oaiBody)
  const llmUrl = `${LLM_BASE_URL}/v1/chat/completions`

  console.error(`[proxy] → ${llmUrl} model=${oaiBody.model} stream=${isStreaming}`)

  const fwdHeaders = {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(oaiBodyStr),
    'Authorization': `Bearer ${LLM_API_KEY}`,
    'Accept': isStreaming ? 'text/event-stream' : 'application/json',
  }

  let llmRes
  try {
    llmRes = await proxyRequest('POST', llmUrl, fwdHeaders, oaiBodyStr)
  } catch (e) {
    console.error('[proxy] Error connecting to LLM:', e.message)
    res.writeHead(503, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({
      error: {
        message: `Cannot connect to local LLM at ${LLM_BASE_URL}: ${e.message}`,
        type: 'api_error',
      },
    }))
    return
  }

  if (llmRes.statusCode !== 200) {
    const errBody = await new Promise(resolve => {
      const chunks = []
      llmRes.on('data', c => chunks.push(c))
      llmRes.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    })
    console.error(`[proxy] LLM returned ${llmRes.statusCode}: ${errBody.slice(0, 200)}`)
    res.writeHead(llmRes.statusCode, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({
      error: {
        message: `LLM server error (${llmRes.statusCode}): ${errBody.slice(0, 500)}`,
        type: 'api_error',
      },
    }))
    return
  }

  if (isStreaming) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'Transfer-Encoding': 'chunked',
    })

    translateOAIStreamToAnthropic(
      llmRes,
      msgId,
      modelName,
      chunk => res.write(chunk),
      () => res.end(),
      err => {
        console.error('[proxy] Stream error:', err.message)
        res.end()
      },
    )
  } else {
    // Non-streaming: collect full response then translate
    const chunks = []
    llmRes.on('data', c => chunks.push(c))
    llmRes.on('end', () => {
      let oaiResp
      try {
        oaiResp = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'Invalid JSON from LLM', type: 'api_error' } }))
        return
      }
      const anthropicResp = oaiToAnthropicResponse(oaiResp, msgId, modelName)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(anthropicResp))
    })
  }
}

// --- Start server ---

const server = http.createServer((req, res) => {
  handleRequest(req, res).catch(err => {
    console.error('[proxy] Unhandled error:', err)
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'Internal proxy error', type: 'api_error' } }))
    }
  })
})

server.listen(PROXY_PORT, '127.0.0.1', () => {
  console.error(`[proxy] Listening on http://127.0.0.1:${PROXY_PORT}`)
  console.error(`[proxy] Set ANTHROPIC_BASE_URL=http://localhost:${PROXY_PORT} to use this proxy`)
})

server.on('error', err => {
  console.error('[proxy] Server error:', err)
  process.exit(1)
})

process.on('SIGTERM', () => { server.close(); process.exit(0) })
process.on('SIGINT', () => { server.close(); process.exit(0) })
