/**
 * MemoryTextSerializer
 *
 * Renders recall/list/relate results as compact text lines for the MCP client.
 *
 * The only consumer of these tools is a model, so the output carries just what
 * the model can act on. Notably:
 * - no uuid (never an input to any tool), no score, no per-row group_id
 * - fresh rows say nothing about freshness; absence of a marker means fresh
 * - a STALE marker names the exact refresh() call that clears it
 */

export default class MemoryTextSerializer {

  /**
   * Render recall hits.
   * @param {Array} results - formatted entities from RecallEntities
   * @param {Object} opts - { group_id } requested group, for the header
   */
  recall = (results, { group_id } = {}) => {
    if (!results || results.length === 0) {
      return this._empty(group_id);
    }

    const groups = [...new Set(results.map(r => r.group_id).filter(Boolean))];
    // An unscoped query can span projects. Without a per-row project the reader
    // cannot tell which codebase a hit describes, which makes the hit unusable.
    const splitByProject = !group_id && groups.length > 1;

    const label = group_id || (groups.length === 1 ? groups[0] : `${groups.length} projects`);
    const header = `${results.length} hit${results.length === 1 ? '' : 's'} · ${label}`;

    let body;
    if (splitByProject) {
      body = groups.map(g => {
        const rows = results.filter(r => r.group_id === g).map(this._entityBlock);
        return ['', `── ${g} ──`, '', ...rows].join('\n');
      });
    } else {
      body = ['', ...results.map(this._entityBlock)];
    }

    return [header, ...body, this._legend(results)].filter(s => s !== null).join('\n');
  }

  /**
   * Marker key, printed once at the bottom and only when a marker is actually
   * present - otherwise it is pure overhead on every call.
   */
  _legend = (results) => {
    const has = (reason) => results.some(r => r.freshness && r.freshness.reason === reason);
    const notes = [];
    if (has('file_modified')) {
      notes.push('STALE = source file changed after the memory was written; run the refresh() shown to update it.');
    }
    if (has('file_missing')) {
      notes.push('GONE = source file no longer exists; the memory describes moved or deleted code.');
    }
    return notes.length ? `\n${notes.join('\n')}` : null;
  }

  /**
   * Render a list/enumeration, grouped by type.
   * @param {Object} result - { group_id, total, by_type } from ListByType
   */
  list = ({ group_id, total, by_type }) => {
    if (!total) {
      return `Nothing stored for ${group_id}.`;
    }

    const sections = Object.keys(by_type).sort().map(type => {
      const rows = by_type[type].map(entry => {
        const marker = this._freshnessMarker(entry);
        const head = `  ${entry.scope}${marker ? `  ${marker}` : ''}`;
        const summary = this._oneLine(entry.summary);
        return summary ? `${head}\n    ${summary}` : head;
      });
      return [`${type} (${by_type[type].length})`, ...rows].join('\n');
    });

    return [`${group_id} · ${total} stored`, ...sections].join('\n\n');
  }

  /**
   * Render relationship hits.
   */
  relate = (results, { group_id } = {}) => {
    if (!results || results.length === 0) {
      return `No relations found${group_id ? ` in ${group_id}` : ''}.`;
    }

    const header = `${results.length} relation${results.length === 1 ? '' : 's'}`
      + (group_id ? ` · ${group_id}` : '');

    const rows = results.map(edge => {
      const kind = edge.rel ? `  [${edge.rel}]` : '';
      const head = `${edge.source} → ${edge.target}${kind}`;
      return edge.fact ? `${head}\n  ${edge.fact}` : head;
    });

    return [header, '', ...rows].join('\n');
  }

  /**
   * One recall hit: a locator line plus its indented summary.
   */
  _entityBlock = (entity) => {
    const parts = [entity.type, entity.scope];

    const location = this._location(entity);
    if (location) parts.push(location);

    // Recency on every row: cheap (a few chars) and it is what tells the reader
    // whether a memory predates the work they are looking at.
    const age = this._age(entity.freshness && entity.freshness.age_hours);
    if (age) parts.push(age);

    const marker = this._freshnessMarker(entity);
    if (marker) parts.push(marker);

    // Only worth naming when the hit came from a project other than the one asked for
    if (entity.cross_group_match && entity.group_id) {
      parts.push(`[group: ${entity.group_id}]`);
    }

    const head = parts.join('  ');
    const body = this._indent(entity.summary);

    return body ? `${head}\n${body}\n` : `${head}\n`;
  }

  /**
   * "src/services/auth.js" or "src/services/auth.js:45-89"
   */
  _location = ({ scope, source_file, source_lines }) => {
    if (!source_file) return '';

    const hasLines = Array.isArray(source_lines) && source_lines.length === 2;

    // `file` memories use the path as their scope, so printing it again adds
    // nothing - unless line numbers narrow it down.
    if (source_file === scope && !hasLines) return '';

    return hasLines
      ? `${source_file}:${source_lines[0]}-${source_lines[1]}`
      : source_file;
  }

  /**
   * Freshness is only worth bytes when it is actionable.
   * Fresh -> nothing. Stale -> the refresh call that fixes it.
   */
  _freshnessMarker = ({ freshness, source_file }) => {
    if (!freshness) return '';

    if (freshness.reason === 'file_missing') {
      return 'GONE';
    }

    if (freshness.stale && freshness.reason === 'file_modified') {
      return `STALE → refresh({file_path:"${source_file}"})`;
    }

    return '';
  }

  /**
   * Compact relative age: 3h, 2d, 2mo, 1y
   */
  _age = (hours) => {
    if (hours == null || Number.isNaN(hours)) return '';
    if (hours < 1) return 'now';
    if (hours < 24) return `${Math.round(hours)}h`;

    const days = Math.round(hours / 24);
    if (days < 30) return `${days}d`;

    const months = Math.round(days / 30);
    return months < 12 ? `${months}mo` : `${Math.round(months / 12)}y`;
  }

  _indent = (text) => {
    if (!text) return '';
    return String(text).trim().split('\n').map(line => `  ${line.trim()}`).join('\n');
  }

  _oneLine = (text, max = 100) => {
    if (!text) return '';
    const flat = String(text).replace(/\s+/g, ' ').trim();
    return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
  }

  _empty = (group_id) => {
    return `No hits${group_id ? ` in ${group_id}` : ''}.`
      + ` Nothing stored for this query — explore, then remember({group_id:"${group_id || '<project>'}", ...}) what you learn.`;
  }
}
