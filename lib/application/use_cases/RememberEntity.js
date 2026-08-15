import { v4 as uuidv4 } from 'uuid';
import logger from '../../infrastructure/logger';
import { validateForWrite } from '../../domain/services/MemoryQuality';

/**
 * RememberEntity Use Case
 *
 * Stores a memory with structured fields. Replaces AddMemory.
 *
 * - Required: type, scope, content, group_id (structured fields)
 * - Optional: source_file, source_lines (for file-mtime freshness)
 * - Upserts by natural key (group_id, type, scope) - no duplicates
 *
 * Writes EXACTLY ONE entity. It used to also create an episode and enqueue it
 * for LLM entity extraction, which shredded each memory into one unanchored
 * `note` per identifier it found (no type, no scope, no source_file) - the
 * source of ~9k junk entities. Relationships are now derived from the
 * structured fields instead; see DeriveRelations.
 */
class RememberEntity {
  constructor({
    entityNodeRepository,
    embedderClient,
    deriveRelations
  }) {
    this.entityNodeRepository = entityNodeRepository;
    this.embedderClient = embedderClient;
    this.deriveRelations = deriveRelations;
  }

  /**
   * Execute the use case
   * @param {Object} input
   * @param {string} input.group_id - Project identifier (required)
   * @param {string} input.type - Entity type: file|func|api|arch|pattern|task|debug|note|index
   * @param {string} input.scope - Identifier: "src/auth.js" or "UserService.login"
   * @param {string} input.content - The memory content (summary)
   * @param {string} input.source_file - Optional: relative path for freshness
   * @param {Array} input.source_lines - Optional: [start, end] line numbers
   * @param {boolean} input.sync - Optional: if true, wait for extraction
   */
  async execute(input) {
    const {
      group_id,
      type,
      scope,
      content,
      source_file = null,
      source_lines = null
      // `sync` is still accepted from older callers and ignored - the write is
      // synchronous now that there is no extraction queue behind it.
    } = input;

    // Validate required fields
    if (!group_id) throw new Error('group_id is required');
    if (!type) throw new Error('type is required');
    if (!scope) throw new Error('scope is required');
    if (!content) throw new Error('content is required');

    const validTypes = ['file', 'func', 'api', 'arch', 'pattern', 'task', 'debug', 'note', 'index'];
    if (!validTypes.includes(type)) {
      throw new Error(`type must be one of: ${validTypes.join(', ')}`);
    }

    // Same gate the cleanup script scores stored entities with, so a memory
    // that would be deleted as junk can never be written in the first place.
    const quality = validateForWrite({ type, scope, content, source_file });
    if (!quality.ok) {
      throw new Error(
        `rejected: ${quality.reason}. `
        + 'Say what the thing does, what it takes, and what it calls - not what its name already says. '
        + 'Pass source_file whenever the memory describes code, and pass the memory text only '
        + '(no tool-call markup).'
      );
    }

    // Generate embedding for the entity
    const embeddingText = `${type} ${scope} ${content}`;
    const embedding = await this.embedderClient.embed(embeddingText);

    // Upsert entity by natural key
    const entity = await this.entityNodeRepository.upsertByNaturalKey({
      uuid: uuidv4(),
      type,
      scope,
      group_id,
      summary: content,
      source_file,
      source_lines,
      labels: [type.toUpperCase()],
      name_embedding: embedding,
      updated_at: new Date().toISOString()
    });

    // Derive relations from the structured fields we just stored. Deterministic
    // and cheap - no LLM, and it can only connect entities that already exist.
    let relations = 0;
    try {
      relations = await this.deriveRelations.forEntity(entity);
    } catch (err) {
      logger.warn({ err, scope }, 'Relation derivation failed');
    }

    return {
      uuid: entity.uuid,
      type: entity.type,
      scope: entity.scope,
      group_id: entity.group_id,
      source_file: entity.source_file,
      updated_at: entity.updated_at,
      status: 'complete',
      message: `Entity stored${relations ? `, ${relations} relation(s) derived` : ''}`
    };
  }
}

export default RememberEntity;
