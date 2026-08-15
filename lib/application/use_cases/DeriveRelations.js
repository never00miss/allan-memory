import crypto from 'crypto';
import path from 'path';
import logger from '../../infrastructure/logger';

/**
 * DeriveRelations
 *
 * Builds the relationship graph from fields that are already stored, instead of
 * asking an LLM to invent entity names.
 *
 * The old path (AddMemory/EpisodeQueue -> extractEntities -> extractFacts)
 * produced 4,023 edges of which ZERO had a file-anchored endpoint: every fact
 * connected two unanchored `note` fragments the extractor had just minted. Here
 * both endpoints must already exist as real memories, resolved by natural key -
 * a relation whose endpoints don't resolve is dropped, never backfilled.
 *
 * Relation kinds ride on the edge's `rel` property (the graph label stays
 * RELATED_TO so existing edge queries keep working); the serializer prints it.
 */

// Module resolution candidates for a relative import, in order
const EXTENSIONS = ['', '.js', '.jsx', '.ts', '.tsx', '/index.js', '/index.ts'];

class DeriveRelations {
  constructor({ entityNodeRepository, entityEdgeRepository }) {
    this.entityNodeRepository = entityNodeRepository;
    this.entityEdgeRepository = entityEdgeRepository;
  }

  /**
   * Derive every relation implied by one entity. Returns the number created.
   */
  async forEntity(entity) {
    if (!entity || !entity.group_id) return 0;

    const edges = [];

    if (entity.type === 'func' && entity.source_file) {
      const file = await this._findFile(entity.group_id, entity.source_file);
      if (file) {
        edges.push(this._edge(file, entity, 'contains', `${file.scope} defines ${entity.scope}`));
      }
    }

    if (entity.type === 'file') {
      edges.push(...await this._importEdges(entity));
    }

    if (entity.type === 'api' && entity.source_file) {
      const handler = await this._findOverlappingFunc(entity);
      if (handler) {
        edges.push(this._edge(entity, handler, 'handled_by', `${entity.scope} is handled by ${handler.scope}`));
      }
    }

    return this._persist(edges);
  }

  /**
   * Derive relations for a whole file after a refresh: containment for each
   * function, imports for the file, and CALLS edges from the extractor's
   * `calls` field. Endpoints that don't resolve are dropped.
   *
   * @param {Object} file - the stored `file` entity
   * @param {Array} funcs - stored `func` entities for that file
   * @param {Object} callsByScope - { "path@name": ["otherFn", ...] }
   */
  async forFile(file, funcs = [], callsByScope = {}) {
    if (!file) return 0;

    const edges = [];

    for (const fn of funcs) {
      edges.push(this._edge(file, fn, 'contains', `${file.scope} defines ${fn.scope}`));
    }

    edges.push(...await this._importEdges(file));

    // CALLS: resolve each callee name against functions we actually have.
    // Same-file callees resolve directly; cross-file ones only resolve if that
    // file has already been indexed, which is the correct conservative bound.
    for (const fn of funcs) {
      const callees = callsByScope[fn.scope] || [];
      for (const callee of callees) {
        const target = await this._findFunc(file.group_id, file.scope, callee);
        if (target && target.uuid !== fn.uuid) {
          edges.push(this._edge(fn, target, 'calls', `${fn.scope} calls ${callee}`));
        }
      }
    }

    return this._persist(edges);
  }

  /**
   * IMPORTS edges, in both directions.
   *
   * Outgoing alone is not enough: files are indexed in arbitrary order, so a
   * file stored before its dependency would never get an edge (and the
   * dependency, stored later, would never look back). Every file therefore
   * also checks which already-stored files import *it*.
   *
   * Only relative imports can resolve to another memory - third-party packages
   * are not entities, which is exactly why `react-router-dom` stays out.
   */
  async _importEdges(fileEntity) {
    const edges = [];

    // Outgoing: this file's deps that resolve to a stored file
    for (const dep of this._parseDeps(fileEntity.summary)) {
      if (!dep.startsWith('.')) continue;

      const resolved = await this._resolveDep(fileEntity, dep);
      if (resolved) {
        edges.push(this._edge(fileEntity, resolved, 'imports', `${fileEntity.scope} imports ${resolved.scope}`));
      }
    }

    // Incoming: stored files whose deps point at this one. String comparison
    // only - no DB lookup per candidate.
    const siblings = await this.entityNodeRepository.findByTypeAndGroup(fileEntity.group_id, 'file', { limit: 1000 });

    for (const other of siblings) {
      if (!other.scope || other.scope === fileEntity.scope) continue;

      for (const dep of this._parseDeps(other.summary)) {
        if (!dep.startsWith('.')) continue;

        if (this._candidatePaths(other.scope, dep).includes(fileEntity.scope)) {
          edges.push(this._edge(other, fileEntity, 'imports', `${other.scope} imports ${fileEntity.scope}`));
          break;
        }
      }
    }

    return edges;
  }

  /**
   * The paths a relative import could resolve to, e.g.
   * ("src/screens/Home.js", "./utils") -> ["src/screens/utils", "src/screens/utils.js", ...]
   */
  _candidatePaths(fromScope, dep) {
    const base = path.posix.join(path.posix.dirname(fromScope), dep);
    return EXTENSIONS.map(ext => path.posix.normalize(base + ext));
  }

  /**
   * Pull the `deps: a, b, c` field out of a file summary.
   */
  _parseDeps(summary) {
    if (!summary) return [];
    const match = /(?:^|\|)\s*deps:\s*([^|\n]*)/i.exec(summary);
    if (!match) return [];
    return match[1].split(',').map(d => d.trim()).filter(Boolean);
  }

  /**
   * Resolve "./utils" from "src/screens/Home.js" to "src/screens/utils.js".
   */
  async _resolveDep(fileEntity, dep) {
    for (const candidate of this._candidatePaths(fileEntity.scope, dep)) {
      const found = await this._findFile(fileEntity.group_id, candidate);
      if (found) return found;
    }

    return null;
  }

  async _findFile(groupId, scope) {
    return this.entityNodeRepository.findByNaturalKey(groupId, 'file', scope);
  }

  async _findFunc(groupId, filePath, name) {
    // Functions are stored as `path@name`
    return this.entityNodeRepository.findByNaturalKey(groupId, 'func', `${filePath}@${name}`);
  }

  /**
   * An api entity's handler is the func in the same file whose line range
   * contains it.
   */
  async _findOverlappingFunc(apiEntity) {
    if (!Array.isArray(apiEntity.source_lines)) return null;

    const funcs = await this.entityNodeRepository.findByTypeAndGroup(apiEntity.group_id, 'func', { limit: 500 });
    const [start, end] = apiEntity.source_lines;

    return funcs.find(f =>
      f.source_file === apiEntity.source_file &&
      Array.isArray(f.source_lines) &&
      f.source_lines[0] <= start && f.source_lines[1] >= end
    ) || null;
  }

  _edge(source, target, rel, fact) {
    return {
      // Deterministic id so re-deriving the same relation is idempotent
      uuid: crypto.createHash('sha1').update(`${source.uuid}|${target.uuid}|${rel}`).digest('hex'),
      source_node_uuid: source.uuid,
      target_node_uuid: target.uuid,
      rel,
      fact,
      group_id: source.group_id,
      created_at: new Date().toISOString(),
      invalid_at: null,
      // Derived edges are deterministic - no embedding call. Never a zero
      // vector: an empty array is distinguishable and re-embeddable.
      fact_embedding: []
    };
  }

  async _persist(edges) {
    let created = 0;

    for (const edge of edges) {
      try {
        await this.entityEdgeRepository.create(edge);
        created++;
      } catch (err) {
        logger.warn({ err, rel: edge.rel, fact: edge.fact }, 'Failed to create relation');
      }
    }

    return created;
  }
}

export default DeriveRelations;
