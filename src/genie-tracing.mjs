import { randomUUID } from 'node:crypto';
import { toolContracts } from './contracts.mjs';

const traceStatuses = new Set(['success', 'error', 'timeout', 'aborted']);
const ignoredSpan = { finish() {} };
const ignoredTurn = { startSpan: () => ignoredSpan, finish() {} };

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
    } catch {
      // Trace delivery is best effort. Error messages may contain private data.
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
        startSpan({ type, name }) {
          if (root.end_time) return ignoredSpan;
          if (type !== 'llm' && !(type === 'tool' && typeof name === 'string' && Object.hasOwn(toolContracts, name))) {
            return ignoredSpan;
          }
          const modelName = type === 'llm' && typeof model === 'string' && model && name === model ? model : undefined;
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
        finish({ status }) {
          if (root.end_time) return;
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
