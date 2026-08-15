/**
 * MemoryQuality - one definition of "junk", shared by every writer.
 *
 * The extraction model is a 7B. It cannot reliably follow an instruction like
 * "do not use vague names" - that line was already in the prompt while the
 * store filled up with entries like:
 *
 *   note  PageHeader  "A component for displaying a page header"
 *
 * So the rules the model can't self-police are enforced here instead, at every
 * write path (remember, refresh, observe-*), and the cleanup script scores
 * stored entities with the same functions. A memory that cleanup would delete
 * as junk can never be written in the first place.
 */

// Raw tool-call markup. Memories have been stored with a trailing
// `</content><parameter name="source_file">README.md` glued onto the summary,
// which also swallowed the source_file that was meant to be set.
const TOOL_MARKUP = /<\/content>|<parameter\s+name=/;

// Words that carry no information when deciding whether a summary says
// anything the scope didn't already say.
const STOPWORDS = new Set([
  'a', 'an', 'the', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
  'of', 'for', 'to', 'in', 'on', 'at', 'by', 'with', 'from', 'into',
  'and', 'or', 'but', 'if', 'then', 'this', 'that', 'these', 'those',
  'it', 'its', 'as', 'used', 'use', 'uses', 'using', 'likely', 'probably',
  'file', 'function', 'method', 'class', 'component', 'module', 'object',
  'variable', 'property', 'value', 'return', 'returns', 'returned',
]);

// Minimum number of meaningful words a summary must add beyond its own scope
const MIN_RESIDUAL_WORDS = 3;

/**
 * Split an identifier into its words: camelCase, snake_case, kebab-case, paths.
 * "vyber-customer-frontend/Assets/logoTransparent" -> [vyber, customer, frontend, assets, logo, transparent]
 */
export function identifierWords(text) {
  if (!text) return [];
  return String(text)
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map(w => w.toLowerCase());
}

/**
 * A generic dictionary definition: "A JavaScript file likely used to..."
 * Opens like a glossary entry and carries no path, field separator, or call.
 */
export function isDictionaryDefinition(summary) {
  if (!summary) return false;
  const s = String(summary).trim();
  if (!/^(A|An|The)\s/.test(s)) return false;
  if (s.includes('|') || s.includes('/') || s.includes('()')) return false;
  return s.split('\n').length === 1 && s.length < 220;
}

/**
 * The summary restates the scope and adds nothing.
 *
 *   scope "PageHeader" + "A component for displaying a page header" -> true
 *   scope "checkQuota" + "Checks quota for tenant; calls fetchQuotaLimitFromService" -> false
 */
export function isIdentifierRestatement(scope, summary) {
  if (!scope || !summary) return false;

  const scopeWords = new Set(identifierWords(scope));
  const residual = new Set(
    identifierWords(summary).filter(w => !scopeWords.has(w) && !STOPWORDS.has(w))
  );

  return residual.size < MIN_RESIDUAL_WORDS;
}

/**
 * Score a stored entity. Used by the cleanup script; `write` reuses the same
 * checks so both agree on what junk is.
 *
 * @returns {{ junk: boolean, reason: string }}
 */
export function scoreEntity({ type, scope, summary, source_file }) {
  if (TOOL_MARKUP.test(summary || '')) {
    return { junk: true, reason: 'summary contains raw tool-call markup' };
  }

  // file/func memories exist to point at code. Without a path they can never be
  // freshness-checked or refreshed - they are structurally broken.
  if ((type === 'file' || type === 'func') && !source_file) {
    return { junk: true, reason: `type=${type} with no source_file - can never be refreshed` };
  }

  if (isDictionaryDefinition(summary)) {
    return { junk: true, reason: 'generic dictionary definition, no identifier or path' };
  }

  // Only applies to unanchored memories: a func summary may legitimately be
  // terse because the scope, path, and line numbers already carry the context.
  if (!source_file && isIdentifierRestatement(scope, summary)) {
    return { junk: true, reason: 'summary restates the scope and adds nothing' };
  }

  return { junk: false, reason: '' };
}

/**
 * Gate for write paths. Throws nothing - callers decide whether to reject the
 * request (remember) or skip the entity (refresh/extraction).
 *
 * @returns {{ ok: boolean, reason: string }}
 */
export function validateForWrite({ type, scope, content, source_file }) {
  const { junk, reason } = scoreEntity({ type, scope, summary: content, source_file });
  return junk ? { ok: false, reason } : { ok: true, reason: '' };
}

export default { identifierWords, isDictionaryDefinition, isIdentifierRestatement, scoreEntity, validateForWrite };
