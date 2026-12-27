import { allergenPatterns } from './contracts.mjs';

const allergyCue = /\ballerg(?:ic|y|ies)\b/;
const beforeNames = /\ballerg(?:ic|y|ies)\s+to\s+([^.!?;]+)/g;
const declared = /\b(?:have|has|with)\s+(?:an?\s+)?(?:(?:severe|mild|serious)\s+)?([^.!?;]+?)\s+allerg(?:y|ies)\b/g;
const suffix = /^(?:an?\s+)?([^.!?;]+?)\s+allerg(?:y|ies)\b/;
const leadingRequest = /^(?:(?:please|can you|could you)\s+)?(?:order|add|get|show|find|check\s*out)\b[^,.!?;]*,\s*/;
const restOfRequest = /(?:,?\s+(?:and\s+)?(?:i(?:[’']?m)?\b|we(?:[’']?re)?\b|please\b|order\b|add\b|find\b|show\b|make\b|keep\b|can you\b|could you\b|under\b|within\b)).*/;
const unspecified = /^(?:food|severe(?: food)?|some|an?|my)$/;
const exclusionCue = '(?:without|avoid|cannot eat|cant eat|cannot have|cant have|hold the|no)';
const leadingExclusion = new RegExp(`^(?:${exclusionCue}\\s+)?(?:(?:any|the)\\s+)?`);
const aliases = Object.entries(allergenPatterns)
  .map(([name, pattern]) => [name, new RegExp(`^(?:${pattern})(?: (?:oil|products?|sauce))?$`)]);

export function parseAllergenList(value) {
  const names = value.toLowerCase().replace(restOfRequest, '').trim().replace(/[.!?]+$/, '')
    .split(/\s*(?:,|\/|\band\b|\bor\b)\s*/).map(name => name.trim().replace(leadingExclusion, '')).filter(Boolean);
  const excluded = new Set();
  const unknown = [];
  for (const name of names) {
    if (/^nuts?$/.test(name)) {
      excluded.add('peanut');
      excluded.add('tree_nut');
      continue;
    }
    const match = aliases.find(([, pattern]) => pattern.test(name));
    if (match) excluded.add(match[0]);
    else unknown.push(name);
  }
  return { excluded: [...excluded], unknown };
}

export function readAllergyIntent(input) {
  if (!allergyCue.test(input)) return null;
  const names = [
    ...[...input.matchAll(beforeNames)].map(match => match[1]),
    ...[...input.matchAll(declared)].map(match => match[1]),
  ];
  if (!names.length) {
    const match = input.replace(leadingRequest, '').match(suffix);
    if (match) names.push(match[1]);
  }

  return parseAllergenList(names.filter(name => !unspecified.test(name.trim())).join(', '));
}

export function readIngredientExclusions(text) {
  const input = text.toLowerCase().replace(/[’']/g, '');
  const terms = [];
  for (const match of input.matchAll(new RegExp(`\\b${exclusionCue}\\s+([^.!?;]+)`, 'g'))) {
    const phrase = match[1].replace(/^(?:any|the)\s+/, '');
    if (/^(?:thanks|need|more|less|one|problem|rush|ordering|placing|changing|adding|waiting|spice\b)/.test(phrase)) continue;
    terms.push(phrase.replace(/\s+(?:under|within|in)\s+\d.*$/, ''));
  }
  if (terms.length) return parseAllergenList(terms.join(', '));
}
