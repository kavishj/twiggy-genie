import { randomUUID } from 'node:crypto';
import { toolContracts } from './contracts.mjs';

const traceStatuses = new Set(['success', 'error', 'timeout', 'aborted', 'rate_limit', 'temporary_http',
  'http_error', 'invalid_stream', 'incomplete_stream']);
const ignoredSpan = { finish() {} };
const ignoredTurn = { startSpan: () => ignoredSpan, finish() {} };

// Only fixed decisions and counts may cross into traces. Never accept free-form reasons.
const decisions = new Set([
  'interpret', 'model_prepare_cart', 'model_review_cart', 'model_adjust_quantity',
  'clarify_first', 'browse', 'choose_for_user', 'specific_order', 'cart_edit', 'checkout', 'lookup',
  'model_text', 'normalized_search', 'corrected_model_filter', 'required_search', 'retry_search', 'search_filters', 'matches',
  'verified_selection', 'no_matches', 'need_selection', 'guard_rejected', 'invalid_decision',
  'provider_limit', 'provider_timeout', 'provider_failure', 'write_uncertain', 'preview_failed', 'decision_limit', 'turn_aborted',
  ...Object.keys(toolContracts).flatMap(name => ['model_', 'called_', 'failed_'].map(prefix => prefix + name)),
  ...['preview', 'high_value', 'placed', 'cart', 'options', 'clarification', 'declined', 'unavailable',
    'tracking', 'cancelled'].map(kind => 'result_' + kind),
]);

const filterNames = new Set(['query', 'dish_query', 'cuisine', 'max_total', 'max_price', 'min_rating',
  'max_eta_minutes', 'min_spice_level', 'max_spice_level', 'diet', 'exclude_allergens', 'restaurant_id']);
const safeFilters = keys => Array.isArray(keys) ? [...filterNames].filter(key => keys.includes(key)) : [];

export function safeDecision(step) {
  if (!decisions.has(step?.code)) return;
  if (step.code === 'search_filters' || step.code === 'retry_search') {
    return { code: step.code, proposed: safeFilters(step.proposed), applied: safeFilters(step.applied) };
  }
  if (step.code === 'matches' && Number.isSafeInteger(step.count) && step.count >= 0) {
    return { code: step.code, count: step.count };
  }
  return { code: step.code };
}

function createRun({ name, type, project, metadata = {}, order = 1, parent }) {
  const id = randomUUID();
  const startTime = new Date().toISOString();
  // LangSmith's dotted order uses microsecond digits to order runs in the same millisecond.
  const sequence = String(order).padStart(3, '0');
  const timestamp = startTime.slice(0, -1).replace(/[-:.]/g, '');
  const dottedOrder = `${timestamp}${sequence}Z${id}`;
  return {
    id,
    name,
    run_type: type,
    session_name: project,
    trace_id: parent?.id ?? id,
    dotted_order: parent ? `${parent.dotted_order}.${dottedOrder}` : dottedOrder,
    ...(parent && { parent_run_id: parent.id }),
    start_time: startTime,
    inputs: {},
    outputs: {},
    extra: { metadata },
  };
}

function finishRun(run, status, usage) {
  const outcome = traceStatuses.has(status) ? status : 'error';
  run.end_time = new Date().toISOString();
  run.status = outcome === 'success' ? 'success' : 'error';
  if (outcome !== 'success') run.error = outcome;
  if (run.run_type !== 'llm' || !usage) return;

  const { inputTokens, outputTokens, totalTokens, cost } = usage;
  const usageMetadata = {};
  for (const [key, value] of Object.entries({
    input_tokens: inputTokens, output_tokens: outputTokens, total_tokens: totalTokens,
  })) {
    if (Number.isSafeInteger(value) && value >= 0) usageMetadata[key] = value;
  }
  if (Number.isFinite(cost) && cost >= 0) usageMetadata.total_cost = cost;
  if (Object.keys(usageMetadata).length) run.outputs.usage_metadata = usageMetadata;
}

export function createGenieTracer({
  enabled = process.env.LANGSMITH_TRACING,
  apiKey = process.env.LANGSMITH_API_KEY,
  endpoint = process.env.LANGSMITH_ENDPOINT || 'https://api.smith.langchain.com',
  project = process.env.LANGSMITH_PROJECT || 'default',
  workspaceId = process.env.LANGSMITH_WORKSPACE_ID,
  model = process.env.GENIE_MODEL ?? 'gpt-4.1-mini',
  models = [model],
  fetch: send = globalThis.fetch,
} = {}) {
  if ((enabled !== true && enabled !== 'true') || !apiKey) return { startTurn: () => ignoredTurn };

  async function publish(runs) {
    try {
      const response = await send(`${endpoint.replace(/\/+$/, '')}/runs/batch`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': apiKey,
          ...(workspaceId && { 'x-tenant-id': workspaceId }),
        },
        body: JSON.stringify({ post: runs, patch: [] }),
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
      });
      await response.body?.cancel();
      if (!response.ok) console.warn('LangSmith trace delivery rejected', response.status);
    } catch {
      console.warn('LangSmith trace delivery failed');
    }
  }

  return {
    startTurn({ mode }) {
      const root = createRun({
        name: 'Genie turn', type: 'chain', project,
        metadata: { mode: mode === 'rules' || mode === 'model' ? mode : 'unknown' },
      });
      const runs = [root];
      return {
        traceId: root.id,
        startSpan({ type, name }) {
          if (root.end_time) return ignoredSpan;
          if (type !== 'llm' && !(type === 'tool' && typeof name === 'string' && Object.hasOwn(toolContracts, name))) {
            return ignoredSpan;
          }
          const modelName = type === 'llm' && typeof name === 'string' && models.includes(name) ? name : undefined;
          const run = createRun({
            name: type === 'llm' ? modelName ?? 'model' : name,
            type, project, parent: root, order: runs.length + 1,
            metadata: modelName ? { ls_model_name: modelName } : undefined,
          });
          runs.push(run);
          return {
            finish({ status, usage }) {
              if (!run.end_time) finishRun(run, status, usage);
            },
          };
        },
        finish({ status, steps = [] }) {
          if (root.end_time) return;
          const safe = steps.map(safeDecision).filter(Boolean);
          if (safe.length) root.outputs.decisions = safe;
          for (const run of runs.slice(1)) {
            if (!run.end_time) finishRun(run, 'aborted');
          }
          finishRun(root, status);
          queueMicrotask(() => { void publish(runs); });
        },
      };
    },
  };
}
