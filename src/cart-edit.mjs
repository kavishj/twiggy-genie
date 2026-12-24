import { portionAnswer } from './intent.mjs';
import { mergeIntentLimits } from './cart-restrictions.mjs';

const editActions = new Set(['quantity', 'remove', 'replace']);
const labelOf = intent => intent.action === 'replace' ? intent.replace : intent.dish;
const questions = {
  item: 'Which item in your cart should I change?',
  quantity: 'How many portions would you like?',
  replacement: 'What would you like to swap it for?',
};
const ruledOut = /(?:^|[,.])\s*(?:not|anything but|anything except|except|(?:please )?(?:leave|keep))\b/i;
const itemName = text => text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
  .replace(/^(?:the |a )/, '').replace(/ please$/, '');
export const cartChangedQuestion = 'Your cart changed while we were talking. What would you like to change?';

export function resolveCartEdit(cart, intent, text, pending) {
  const answering = pending && (
    (intent.action === 'order' && !intent.explicitOrder) || intent.action === pending.intent.action
  );
  if (!answering && !editActions.has(intent.action)) return null;
  if (answering && pending.revision !== cart.revision) return { question: cartChangedQuestion };
  if (!cart.items.length) return { question: 'Which dish would you like to order?' };

  let edit = intent;
  let label = labelOf(intent);
  let targetId;
  if (answering) {
    if (ruledOut.test(text)) {
      return { question: questions[pending.missing], pending };
    }
    edit = {
      ...pending.intent,
      ...mergeIntentLimits(pending.intent, intent),
      quantity: intent.quantity ?? pending.intent.quantity,
    };
    label = pending.label;
    targetId = pending.targetId;
    if (intent.action === 'replace' || pending.missing === 'replacement') {
      edit.dish = intent.dish ?? edit.dish;
      edit.maxSpice = intent.maxSpice ?? edit.maxSpice;
      edit.minSpice = intent.minSpice ?? edit.minSpice;
    }
    if (pending.missing === 'item') {
      label = labelOf(intent) ?? label;
      const exact = cart.items.filter(item => itemName(item.name) === itemName(text));
      if (exact.length === 1) targetId = exact[0].id;
    } else if (pending.missing === 'quantity') {
      edit.quantity ??= portionAnswer(text);
    }
  }

  const clarify = (missing, targetId) => ({
    question: questions[missing],
    pending: { revision: cart.revision, intent: edit, label, missing, targetId },
  });
  const targets = targetId ? cart.items.filter(item => item.id === targetId)
    : label ? cart.items.filter(item => item.name.toLowerCase().includes(label.toLowerCase()))
      : cart.items;
  if (targets.length !== 1) return clarify('item');
  const [target] = targets;
  if (edit.action === 'quantity' && edit.quantity === undefined) {
    return clarify('quantity', target.id);
  }
  if (edit.action === 'replace' && !edit.dish && edit.minSpice === undefined && edit.maxSpice === undefined) {
    return clarify('replacement', target.id);
  }
  return { target, intent: edit };
}
