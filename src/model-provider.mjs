import { setTimeout as delay } from 'node:timers/promises';

class ModelProviderError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ModelProviderError';
    this.code = code;
  }
}

const malformed = message => new ModelProviderError('invalid_stream', message);
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function parseObject(json, message) {
  let value;
  try {
    value = JSON.parse(json);
  } catch {
    throw malformed(message);
  }
  if (!isObject(value)) throw malformed(message);
  return value;
}

async function* readEvents(body) {
  let pendingLine = '';
  let dataLines = [];
  let afterCarriageReturn = false;
  for await (let chunk of body.pipeThrough(new TextDecoderStream('utf-8', { fatal: true }))) {
    if (afterCarriageReturn && chunk.startsWith('\n')) chunk = chunk.slice(1);
    afterCarriageReturn = chunk.endsWith('\r');
    const lines = (pendingLine + chunk).split(/\r\n|\n|\r/);
    pendingLine = lines.pop();
    for (const line of lines) {
      if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
      if (line === '' && dataLines.length) {
        yield dataLines.join('\n');
        dataLines = [];
      }
    }
  }
}

function appendToolCall(calls, part, google) {
  if (!Number.isSafeInteger(part?.index) || part.index < 0 ||
      (part.type != null && part.type !== 'function') || (part.function != null && !isObject(part.function))) {
    throw malformed('Model returned an invalid tool call.');
  }
  const call = calls.get(part.index) ?? { id: '', name: '', arguments: '' };
  const signature = google ? part.extra_content?.google?.thought_signature : undefined;
  if (signature != null) {
    if (typeof signature !== 'string' || signature.length > 65_536) throw malformed('Invalid tool signature.');
    call.signature = signature;
  }
  const fragments = { id: part.id, name: part.function?.name, arguments: part.function?.arguments };
  for (const [key, fragment] of Object.entries(fragments)) {
    if (fragment == null) continue;
    if (typeof fragment !== 'string') throw malformed('Model returned an invalid tool call.');
    call[key] += fragment;
  }
  calls.set(part.index, call);
}

function completeToolCalls(calls) {
  const toolCalls = [...calls.keys()].sort((left, right) => left - right).map(index => calls.get(index));
  const ids = new Set();
  for (const call of toolCalls) {
    if (!call.id || !call.name || ids.has(call.id)) throw malformed('Model returned an invalid tool call.');
    ids.add(call.id);
    parseObject(call.arguments, 'Model returned invalid tool arguments.');
  }
  return toolCalls;
}

const tokenCount = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const price = value => Number.isFinite(value) && value >= 0 ? value : null;

function completeUsage(usage, config) {
  const inputTokens = tokenCount(usage?.prompt_tokens);
  const outputTokens = tokenCount(usage?.completion_tokens);
  let cost = price(usage?.cost);
  if (cost === null && [inputTokens, outputTokens, price(config.inputRate), price(config.outputRate)].every(value => value !== null)) {
    cost = price((inputTokens * config.inputRate + outputTokens * config.outputRate) / 1_000_000);
  }
  return { inputTokens, outputTokens, cost };
}

async function readCompletion(body, hasTools, onText, google) {
  const textParts = [];
  const calls = new Map();
  let finishReason;
  let usage;
  let done = false;
  for await (const event of readEvents(body)) {
    if (event.trim() === '[DONE]') {
      done = true;
      break;
    }
    const chunk = parseObject(event, 'Model returned an invalid stream event.');
    if (chunk.error != null) throw new ModelProviderError('provider_error', 'Model provider reported an error.');
    if (!Array.isArray(chunk.choices) || chunk.choices.length > 1) {
      throw malformed('Model returned an invalid completion.');
    }
    if (chunk.usage != null) usage = chunk.usage;
    if (chunk.choices.length === 0) continue;

    const choice = chunk.choices[0];
    const delta = choice?.delta ?? {};
    if (finishReason || choice?.index !== 0 || !isObject(delta)) throw malformed('Model returned an invalid completion.');
    if (delta.refusal) throw new ModelProviderError('content_filter', 'Model declined to generate a completion.');
    if (delta.function_call != null) throw malformed('Model returned an unsupported function call.');
    if (delta.tool_calls != null) {
      if (!hasTools || !Array.isArray(delta.tool_calls)) throw malformed('Model returned an invalid tool call.');
      for (const part of delta.tool_calls) {
        // Gemini sends a single call with its ID and signature but no index.
        const singleton = google && part?.index == null && delta.tool_calls.length === 1
          && !calls.size && part?.id && part.function?.name;
        appendToolCall(calls, singleton ? { ...part, index: 0 } : part, google);
      }
    }
    if (delta.content != null && typeof delta.content !== 'string') throw malformed('Model returned invalid text.');
    if (delta.content) {
      textParts.push(delta.content);
      // A tool-enabled response may start with text and then request a tool.
      if (!hasTools) onText?.(delta.content);
    }
    finishReason = choice.finish_reason;
  }

  if (!done || !finishReason) throw new ModelProviderError('incomplete_stream', 'Model response ended before completion.');
  if (finishReason === 'length') throw new ModelProviderError('length', 'Model reached its response limit.');
  if (finishReason === 'content_filter') throw new ModelProviderError('content_filter', 'Model declined to generate a completion.');
  const expectedFinish = calls.size ? 'tool_calls' : 'stop';
  if (finishReason !== expectedFinish && !(google && calls.size && finishReason === 'stop')) {
    throw malformed('Model returned an invalid completion reason.');
  }
  const toolCalls = completeToolCalls(calls);
  if (hasTools && !toolCalls.length && onText) {
    for (const part of textParts) onText(part);
  }
  return { text: textParts.join(''), toolCalls, usage };
}

function retryDelay(response) {
  const value = response.headers.get('retry-after')?.trim();
  if (!value) return;
  const ms = /^\d+(\.\d+)?$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  if (Number.isFinite(ms)) return Math.max(0, ms) + 250;
}

export async function requestModel({ model, messages, tools = [], signal, onText, allowRetry = true, onRetry }) {
  if (!model?.key || !model.base || !model.model) {
    throw new ModelProviderError('configuration', 'Model provider configuration is incomplete.');
  }
  const requestSignal = signal ?? AbortSignal.timeout(8000);
  const hasTools = tools.length > 0;
  try {
    const url = `${model.base.replace(/\/+$/, '')}/chat/completions`;
    const google = new URL(url).hostname === 'generativelanguage.googleapis.com';
    const options = {
      method: 'POST', signal: requestSignal, redirect: 'error',
      headers: { Authorization: `Bearer ${model.key}`, 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify({
        model: model.model, messages, ...(hasTools && { tools }),
        ...(hasTools && !google && { parallel_tool_calls: false }),
        stream: true, stream_options: { include_usage: true },
      }),
    };
    let response = await fetch(url, options);
    const retryAfter = retryDelay(response);
    if (allowRetry && response.status === 429 && retryAfter <= 6250) {
      await response.body?.cancel();
      // An explicit rejection can be retried once before any model output or tool action.
      await delay(retryAfter, undefined, { signal: requestSignal });
      onRetry?.();
      response = await fetch(url, options);
    }
    if (!response.ok) {
      await response.body?.cancel();
      if ([429, 502, 503, 504].includes(response.status)) {
        const error = response.status === 429
          ? new ModelProviderError('rate_limit', 'Model provider rate limit reached.')
          : new ModelProviderError('temporary_http', 'Model provider temporarily unavailable.');
        error.retryAfterMs = retryDelay(response);
        throw error;
      }
      throw new ModelProviderError('http_error', `Model provider returned HTTP ${response.status}.`);
    }
    const mediaType = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
    if (!response.body || mediaType !== 'text/event-stream') {
      await response.body?.cancel();
      throw malformed('Model provider did not return an event stream.');
    }
    const completion = await readCompletion(response.body, hasTools, onText, google);
    return { ...completion, usage: completeUsage(completion.usage, model) };
  } catch (error) {
    if (error instanceof ModelProviderError) throw error;
    if (requestSignal.aborted) {
      if (requestSignal.reason?.name === 'TimeoutError') throw new ModelProviderError('timeout', 'Model request timed out.');
      throw new ModelProviderError('aborted', 'Model request was aborted.');
    }
    throw new ModelProviderError('unavailable', 'Model provider connection failed.');
  }
}
