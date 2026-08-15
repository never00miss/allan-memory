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

const AGED_HINT_HOURS = 720; // 30 days - soft hint only, never a staleness claim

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

    const header = `${results.length} hit${results.length === 1 ? '' : 's'}`
      + (group_id ? ` · ${group_id}` : '');

    return [header, '', ...results.map(this._entityBlock)].join('\n');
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
      const head = `${edge.source} → ${edge.target}`;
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
  _location = ({ source_file, source_lines }) => {
    if (!source_file) return '';
    if (Array.isArray(source_lines) && source_lines.length === 2) {
      return `${source_file}:${source_lines[0]}-${source_lines[1]}`;
    }
    return source_file;
  }

  /**
   * Freshness is only worth bytes when it is actionable.
   * Fresh -> nothing. Stale -> the refresh call that fixes it.
   */
  _freshnessMarker = ({ freshness, source_file }) => {
    if (!freshness) return '';

    if (freshness.reason === 'file_missing') {
      return 'GONE: source file no longer exists';
    }

    if (freshness.stale && freshness.reason === 'file_modified') {
      return `STALE: file changed since stored → refresh({file_path:"${source_file}"})`;
    }

    // Non-file memories never go stale on a timer, but age is worth a nudge
    // once it is large enough to matter.
    if (!source_file && freshness.age_hours > AGED_HINT_HOURS) {
      return `(aged ${Math.round(freshness.age_hours / 24)}d)`;
    }

    return '';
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
