# Model-powered Genie using Twiggy’s MCP tools

## Problem Statement

Customers can order in Twiggy’s web chat, but Genie currently recognizes a fixed set of phrases, follows programmed tool sequences, and constructs replies from templates. The optional model only extracts a few food terms when the rules need help. Customers who use unfamiliar wording or refer to earlier items in a conversation can get stuck even when Twiggy has the right tools and inventory.

The brief requires a web agent that uses the same MCP tools as external assistants. An LLM with tool calling is suggested. For this implementation, the model will drive Genie’s conversation and ordinary tool selection. The checkout and commerce controls must work independently of the model.

## Solution

When a model provider is configured, Genie will use the model to interpret the current conversation, select eligible Twiggy MCP tools, and write grounded replies. The live cart, tool activity, and order tracking will reflect actual server results. Genie will ask one question when more information is needed and show the exact basket before checkout. Customers can still use the rules-based chat in a keyless local setup.

Operators can enable LangSmith to inspect model and tool activity and use the existing evaluation harness to compare the model and rules modes on the supplied intents and additional conversations.

## User Stories

1. As a customer, I want to describe what I feel like eating in my own words, so that I can find a dish without knowing how Twiggy expects me to ask.
2. As a customer, I want Genie to distinguish browsing from ordering, so that asking for options does not change my cart.
3. As a customer, I want options grounded in the current catalogue, so that I can order the dish Genie recommends.
4. As a customer with a diet preference, I want it applied across the conversation, so that an edit or follow-up still respects it.
5. As a customer with an allergy, I want Genie to apply exclusions I give in chat as well as those in my profile, so that I can avoid dishes the catalogue identifies as containing those allergens.
6. As a customer who gives an unclear or unsupported allergy, I want Genie to ask one question before changing my cart, so that it does not guess what I can eat.
7. As a customer with a budget, I want the entire basket to respect my cap and my profile budget to apply by default, so that adding portions or swapping dishes does not surprise me at checkout.
8. As a customer with a delivery deadline, I want the basket’s estimated delivery time to respect that deadline, so that I can decide if the order is worth placing.
9. As a customer with one item in my cart, I want to say “make it two,” so that I can update the quantity without repeating the dish name.
10. As a customer with multiple cart items, I want Genie to ask which item I mean when my request is ambiguous, so that the wrong item stays untouched.
11. As a customer answering a clarifying question, I want Genie to remember my earlier request and its constraints, so that I only need to fill in the missing detail.
12. As a customer trying to change a dish, I want to ask for a less spicy replacement, so that I can keep my other cart items and preferences.
13. As a customer correcting or declining a request, I want Genie to respect that correction, so that it does not perform a cart edit or checkout I disallowed.
14. As a customer reviewing checkout, I want to see the items, quantities, restaurant, total, address, and ETA from the actual cart, so that I can approve the order with confidence.
15. As a customer with an order above ₹2,000, I want to approve the higher total and then separately approve the refreshed preview, so that I have a final opportunity to review it.
16. As a customer with multiple tabs or sessions, I want stale previews to be rejected, so that approving one basket cannot place a different order.
17. As a customer facing an interruption, I want to know what is saved in my cart and whether an order exists, so that I can recover without duplicating an action.
18. As a customer waiting for Genie, I want to see tool activity and streamed replies, so that I can follow what Genie is doing.
19. As a customer tracking an order, I want the chat and live cart to show actual order status and cancellation results, so that I can tell what happened.
20. As an external MCP client user, I want Twiggy’s tools to work with my bearer token independently of Genie’s model settings, so that I can keep using my preferred assistant.
21. As a contributor, I want to run Genie without model credentials, so that I can develop and reproduce the rules baseline locally.
22. As an operator, I want to trace model and MCP calls and their outcomes in LangSmith, so that I can diagnose slow requests and failures.
23. As a customer, I want operational traces to exclude sensitive details, so that observability does not expose my chat, profile, or approval credentials.
24. As a submission reviewer, I want separately identified model-mode and rules-mode results, so that I can tell how the live model performed and what it cost.

## Implementation Decisions

- Keep the existing authenticated chat API, browser event contract, and remote MCP endpoint. Genie calls the authenticated MCP server with the user’s session. External clients retain the required eight tools and evaluation-token flow.
- Make native model tool calling the normal Genie path when a provider is configured. Give the model the eligible tool schemas, bounded conversation context, and the tool results it needs to decide the next step. Validate names and arguments server-side, bound model steps and turn time, and execute mutations sequentially. The rules mode remains available without a key and runs without model network calls.
- Reuse the existing server-side OpenAI-compatible primary and allow opt-in Google and NVIDIA backups. Keep credentials and rates separate. Verify tool calling, streaming and usage with each enabled model before reporting live results.
- Keep conversation context scoped to the login session. Preserve unresolved clarification and active constraints through follow-ups. Resolve ambiguous references before mutation and use the cart revision when resuming an edit. A changed cart prompts a fresh review of the intended edit.
- Enforce the effective diet, known allergen exclusions, budget, and ETA across the resulting cart. Apply the profile budget by default and honor an explicit user total cap under the existing cart rules. Apply the existing checks for explicit restrictions and negations to the user's message before allowing a model-proposed write. Merge profile, cart, and confirmed chat restrictions into validated MCP calls in code. A provider response cannot waive these checks or mark an unsupported allergen as verified. Exclude catalogue descriptions from tool responses and treat other catalogue text as data. Keep guardrails in Genie and the commerce layer where each has the necessary context.
- Use successful tool results to render checkout previews and confirm placement, cancellation, and tracking outcomes. Show a single clarifying question when essential information is missing. Preserve live cart updates and readable tool events. Stream model-generated conversational text without reporting an unverified cart change or order outcome.
- Genie’s server produces the ordinary checkout preview on request or after a cart edit. It handles explicit approval and calls placement directly, without another model round trip. Model-mode approval must include the confirmation ID for the reviewed cart in the current login session. Above ₹2,000, the first approval acknowledges the total and produces a fresh preview. Placement requires separate approval of that preview. Commerce remains responsible for confirmation expiry, cart revision checks, account isolation, and one-time consumption. The external MCP contract continues to support assistants that collect their own user approval.
- Allow fallback on explicit HTTP 429, 502, 503 and 504 responses only before emitting text or attempting a write. Preserve verified read results, enforce shared deadlines, and report the providers attempted. If recovery fails, end the turn with a clear recovery path. If a write may have occurred, read authoritative state and show the customer what is known. Avoid automatically switching to the rules path or replaying an operation with an uncertain outcome.
- Add opt-in, metadata-only LangSmith tracing for a Genie turn with child spans for model requests and MCP calls. Allowlist model identifier, tool name, duration, token usage, cost when available, and sanitized status or error category. Exclude raw chat, tool arguments and results, profile values, addresses, allergens, bearer tokens, and confirmation IDs. Tracing failures must not change customer outcomes. Keep browser tool activity and eval output available independently of tracing. Include a trace ID in each traced turn and expose a safe decision sequence in both the eval and LangSmith. Allowlist decision codes, filter field names and result counts. Warn on failed exports without recording private diagnostics.
- Label reported evaluation results with agent mode and, for model mode, the provider and model. Aggregate model usage across the turn, report unknown provider costs as unknown, and keep the result of each supplied intent visible even when a separate catalogue limitation explains a failure.

## Testing Decisions

- Use the authenticated chat API as the primary integration seam. Script the provider responses, exercise the real MCP endpoint and commerce engine with fresh test users, read streamed events, and verify the saved cart and orders. Follow the existing Genie integration tests and the eval’s catalogue-based scorer. Test customer-visible outcomes and recorded state rather than exact prompt text or a particular legal sequence of read-only calls.
- Cover a model choosing a tool based on an earlier result, a browse request that leaves the cart alone, a paraphrased order, quantity changes, a less-spicy swap, a clarification and follow-up, a changed cart, and a negated request. Verify that stored state and the visible preview agree.
- Cover diet and allergy conflicts, unsupported exclusions, budget and ETA limits, closed venues, injected catalogue language, unknown tools, malformed arguments, and an attempted premature placement. Check that no disallowed basket or order is saved.
- Cover approval of a valid preview, refusal, expiry, stale tabs, replays, and both stages above ₹2,000. A single valid final approval saves exactly one matching order. Exercise a satisfiable high-value fixture separately because the supplied bulk biryani case cannot reach the high-value checkout branch with the current city inventory and budget.
- Cover provider failure before and after a write, including an uncertain write outcome. Check that recovery reports the saved state without replaying a cart edit or an order. Verify that keyless mode still works and that tracing can be disabled or fail without breaking chat. Exercise a vague request without tools, a delegated meal after an early stop, a preference-only retry with unchanged restrictions and a named dish with no inventory.
- Verify tracing with a test collector so assertions can check safe field names, usage, and nesting, including sanitization of error details. Perform one live LangSmith smoke check using synthetic data when credentials are available.
- Run the supplied 40 intents against the rules baseline and a configured live model. Report task success, constraint violations, errors, average MCP calls, latency, and cost by mode. Include additional multi-turn and paraphrase cases separately, preserve the raw totals, and explain catalogue misses without excluding them from the supplied score.

## Out of Scope

- Switching providers after a write attempt or streamed reply, provider-specific UI, or end-user API key management.
- Real payments, live restaurant fulfillment, catalogue expansion, and changes to the required external MCP interface.
- Voice ordering, group orders, preference memory from past orders, and other competition bonus features.

## Further Notes

- The verified rules baseline on the supplied cases was 35/40, with zero detected constraint violations or execution errors, 3.73 average MCP calls, approximately 125 ms mean latency in that run, and no model calls. A live-model result is pending implementation.
- LangSmith documents [conditional tracing and payload redaction](https://docs.langchain.com/langsmith/conditional-tracing).
