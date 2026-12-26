const historyLength = 8;
const exchangeLength = 3;
const exchangeCharacters = 12_000;
const positions = ['first', 'second', 'third', 'fourth'];

export function resolveOfferedDish(state, { text, intent, browse }) {
  if (browse) delete state.modelOptions;
  const ordinal = text.match(/\b(first|second|third|fourth)(?: (?:one|option|dish))?(?:[, ]+please)?[.! ]*$/i)?.[1].toLowerCase();
  const implicit = /\b(?:ill take|ill have|id like|order|add|get me|send me) (?:it|that(?: one)?|this(?: one)?)(?:[, ]+please)?[.! ]*$/.test(text.toLowerCase().replace(/[’']/g, ''));
  if (browse || intent.dish || intent.action !== 'order' || !(ordinal || implicit)) return {};
  const options = state.modelOptions ?? [];
  const chosen = ordinal ? options[positions.indexOf(ordinal)] : options.length === 1 ? options[0] : undefined;
  return { chosen, ambiguous: !chosen };
}

function redact(text, profile) {
  const address = profile.address;
  if (!address || address.toLowerCase() === profile.city.toLowerCase()) return text;
  return text.replace(new RegExp(RegExp.escape(address), 'gi'), '[delivery address]');
}

function recentHistory(state, profile) {
  return (state.modelHistory ?? []).slice(-historyLength)
    .filter(message => ['user', 'assistant'].includes(message?.role) && typeof message.content === 'string')
    .map(({ role, content }) => ({
      role, content: redact(content, profile).slice(0, role === 'user' ? 700 : 450),
    }));
}

export function rememberModelExchange(state, profile, text, result) {
  state.modelHistory = [
    ...recentHistory(state, profile),
    { role: 'user', content: redact(text, profile).slice(0, 700) },
    { role: 'assistant', content: redact(result.message, profile).slice(0, 450) },
  ].slice(-historyLength);
}

export function modelTranscript({ state, profile, text, facts }) {
  const history = recentHistory(state, profile);
  const current = {
    role: 'user', content: JSON.stringify({ request: redact(text, profile), session_context: facts }),
  };
  const exchanges = [];
  let characters = 0;
  return {
    messages(instructions) {
      return [{ role: 'system', content: instructions }, ...history, current,
        ...exchanges.flatMap(exchange => exchange.messages)];
    },
    record({ id, name, input }, result) {
      const messages = [
        { role: 'assistant', content: null, tool_calls: [
          { id, type: 'function', function: { name, arguments: JSON.stringify(input) } },
        ] },
        { role: 'tool', tool_call_id: id, content: JSON.stringify(result) },
      ];
      const size = JSON.stringify(messages).length;
      exchanges.push({ messages, size });
      characters += size;
      while (exchanges.length > exchangeLength || characters > exchangeCharacters && exchanges.length > 1) {
        characters -= exchanges.shift().size;
      }
    },
  };
}
