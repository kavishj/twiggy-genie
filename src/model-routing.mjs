import { requestModel } from './model-provider.mjs';

function rates(env, prefix) {
  const read = key => {
    const value = env[prefix + key]?.trim();
    return value ? Number(value) : undefined;
  };
  return { inputRate: read('_INPUT_USD_PER_MTOK'), outputRate: read('_OUTPUT_USD_PER_MTOK') };
}

export function configuredModels(env = process.env) {
  return [
    {
      key: env.GENIE_GOOGLE_API_KEY?.trim(), base: 'https://generativelanguage.googleapis.com/v1beta/openai',
      model: env.GENIE_GOOGLE_MODEL || 'gemini-3.5-flash-lite', ...rates(env, 'GENIE_GOOGLE'),
    },
    {
      key: env.GENIE_API_KEY?.trim(), base: env.GENIE_API_BASE ?? 'https://api.openai.com/v1',
      model: env.GENIE_MODEL ?? 'gpt-4.1-mini', ...rates(env, 'GENIE'),
    },
    {
      key: env.GENIE_NVIDIA_API_KEY?.trim(), base: 'https://integrate.api.nvidia.com/v1',
      model: env.GENIE_NVIDIA_MODEL || 'qwen/qwen4-35b-a3b', ...rates(env, 'GENIE_NVIDIA'),
    },
  ].filter(model => model.key);
}

export function modelIdentity(model) {
  let provider;
  try { provider = new URL(model.base).hostname; } catch { provider = 'openai-compatible'; }
  return { provider, model: model.model };
}

// Cooldowns belong to the server. The selected provider and write lock belong to one turn.
export function createProviderRouter(models, send = requestModel) {
  const cooldowns = new Map();
  return function startInference(turn) {
    if (!models.length) return null;
    let index = 0;
    let locked = false;
    const attempts = [];
    return {
      attempts,
      lock() { locked = true; },
      async request({ messages, tools, signal, onText, validate }) {
        let lastError;
        while (index < models.length) {
          signal.throwIfAborted();
          const model = models[index];
          const cooling = cooldowns.get(model);
          if (!locked && cooling?.until > Date.now()) {
            lastError = cooling.error;
            index += 1;
            continue;
          }
          const identity = { ...modelIdentity(model), fallback: index > 0 };
          let attempt = { ...identity };
          attempts.push(attempt);
          const span = turn?.startSpan({ type: 'llm', name: model.model });
          let started = false;
          try {
            const response = await send({
              model, messages: messages(index), tools, signal,
              onText: onText && (chunk => {
                started = true;
                onText(chunk);
              }),
              allowRetry: !locked && index === models.length - 1,
              onRetry() {
                attempt.status = 'rate_limit';
                attempt = { ...identity };
                attempts.push(attempt);
              },
            });
            started = true;
            signal.throwIfAborted();
            const decision = validate(response);
            attempt.status = 'success';
            span?.finish({ status: 'success', usage: response.usage });
            return { ...decision, source: index };
          } catch (error) {
            const transient = ['rate_limit', 'temporary_http'].includes(error?.code);
            const status = ['timeout', 'aborted'].includes(error?.code) ? error.code : 'error';
            attempt.status = transient ? error.code : status;
            span?.finish({ status: error?.code ?? status });
            if (!transient || started || signal.aborted) throw error;
            // Only explicit HTTP rejections before a stream starts are eligible.
            const wait = error.retryAfterMs ?? (error.code === 'rate_limit' ? 30_000 : 5000);
            const until = Date.now() + wait;
            if ((cooldowns.get(model)?.until ?? 0) < until) cooldowns.set(model, { until, error });
            if (locked) throw error;
            lastError = error;
            index += 1;
          }
        }
        throw lastError;
      },
    };
  };
}
