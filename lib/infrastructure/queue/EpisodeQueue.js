import { v4 as uuidv4 } from 'uuid';
import logger from '../logger';

/**
 * EpisodeQueue - Per-group sequential processing queue
 * Ensures episodes for the same group are processed sequentially
 */
// Vague patterns that indicate low-quality extraction
const VAGUE_ENTITY_NAMES = new Set([
  'purpose', 'the file', 'the FILE', 'file', 'function', 'class', 'module', 'object',
  'variable', 'export', 'import', 'config', 'data', 'helper', 'util', 'utils', 'index'
]);
const VAGUE_FACTS = ['depends on', 'is exported from', 'is used', 'is a', 'contains', 'has'];
const VAGUE_SUMMARY_PATTERNS = [/^a\s+(function|class|method|module|file|object|variable)\s+(that\s+)?(likely|probably|might)/i];

// Extraction returns names only now (they are resolved against stored
// memories, never used to mint nodes), so there is no summary to score here -
// summary quality is enforced at the write paths by MemoryQuality instead.
function isQualityEntity(entity) {
  if (!entity.name || entity.name.trim().length < 2) return false;
  if (VAGUE_ENTITY_NAMES.has(entity.name.toLowerCase())) return false;
  if (entity.summary && VAGUE_SUMMARY_PATTERNS.some(p => p.test(entity.summary))) return false;
  return true;
}

function isQualityFact(fact) {
  if (!fact.fact || fact.fact.trim().length < 10) return false;
  const lower = fact.fact.toLowerCase().trim();
  if (VAGUE_FACTS.some(v => lower === v)) return false;
  if (lower.startsWith('is exported from')) return false;
  return true;
}

class EpisodeQueue {
  constructor({ llmClient, embedderClient, episodeRepository, entityNodeRepository, entityEdgeRepository }) {
    this.llmClient = llmClient;
    this.embedderClient = embedderClient;
    this.episodeRepository = episodeRepository;
    this.entityNodeRepository = entityNodeRepository;
    this.entityEdgeRepository = entityEdgeRepository;
    
    // Queue state per group
    this.queues = new Map(); // group_id -> { processing: boolean, items: [] }
    this.semaphoreLimit = parseInt(process.env.SEMAPHORE_LIMIT || '2');
    this.activeTasks = 0;
  }
  
  /**
   * Enqueue an episode for processing
   * @param {Object} episode - Episode to process
   * @returns {Promise<Object>} - Processing result
   */
  async enqueue(episode) {
    const groupId = episode.group_id || process.env.DEFAULT_GROUP_ID || 'main';
    
    return new Promise((resolve, reject) => {
      // Get or create queue for this group
      if (!this.queues.has(groupId)) {
        this.queues.set(groupId, { processing: false, items: [] });
      }
      
      const queue = this.queues.get(groupId);
      queue.items.push({ episode, resolve, reject });
      
      // Start processing if not already running
      this._processQueue(groupId);
    });
  }
  
  /**
   * Process an episode immediately (synchronous, bypasses queue)
   * Use for high-priority items that need immediate processing
   * @param {Object} episode - Episode to process
   * @returns {Promise<Object>} - Processing result
   */
  async processNow(episode) {
    return this._processEpisode(episode);
  }
  
  /**
   * Process queue for a specific group
   * @param {string} groupId - Group ID
   */
  async _processQueue(groupId) {
    const queue = this.queues.get(groupId);
    
    if (!queue || queue.processing || queue.items.length === 0) {
      return;
    }
    
    // Wait for semaphore
    while (this.activeTasks >= this.semaphoreLimit) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    
    queue.processing = true;
    this.activeTasks++;
    
    const { episode, resolve, reject } = queue.items.shift();
    
    try {
      const result = await this._processEpisode(episode);
      resolve(result);
    } catch (error) {
      logger.error({ groupId, err: error }, 'Episode processing failed');
      reject(error);
    } finally {
      this.activeTasks--;
      queue.processing = false;
      
      // Continue processing next item
      if (queue.items.length > 0) {
        setImmediate(() => this._processQueue(groupId));
      }
    }
  }
  
  /**
   * Process a single episode
   * @param {Object} episode - Episode to process
   * @returns {Object} - Processing result
   */
  async _processEpisode(episode) {
    logger.info({ uuid: episode.uuid, name: episode.name }, 'Processing episode');
    
    const content = episode.episode_body || episode.content || '';
    const groupId = episode.group_id || process.env.DEFAULT_GROUP_ID || 'main';
    
    // Step 1: Extract entities from content
    logger.debug('Extracting entities...');
    let extractedEntities = await this.llmClient.extractEntities(content);
    // Filter low-quality entities
    extractedEntities = extractedEntities.filter(isQualityEntity);
    logger.info({ count: extractedEntities.length }, 'Entities extracted (after quality filter)');
    
    if (extractedEntities.length === 0) {
      return {
        episode_uuid: episode.uuid,
        entities_created: 0,
        facts_created: 0,
        message: 'No entities found in content'
      };
    }
    
    // Step 2: Extract relationships between entities
    logger.debug('Extracting facts...');
    let extractedFacts = await this.llmClient.extractFacts(content, extractedEntities);
    // Filter low-quality facts
    extractedFacts = extractedFacts.filter(isQualityFact);
    logger.info({ count: extractedFacts.length }, 'Facts extracted (after quality filter)');
    
    // Step 3: Resolve entities against memories that already exist.
    //
    // This loop used to CREATE a node for every name the extractor returned,
    // with no type, no scope, and no source_file - `create()` then defaulted
    // those to type:'note', scope:<name>, which is precisely the junk signature
    // that filled the store with ~9k unanchored fragments. It now resolves
    // only; a name that doesn't match an existing memory is dropped.
    logger.debug('Resolving entities against stored memories...');
    const savedEntities = [];
    let unresolved = 0;

    for (const entity of extractedEntities) {
      const existing = await this.entityNodeRepository.findByNameAndGroup(entity.name, groupId);

      if (existing) {
        savedEntities.push(existing);
      } else {
        unresolved++;
        logger.debug({ name: entity.name }, 'Dropped - no stored memory with this name');
      }
    }

    if (unresolved > 0) {
      logger.info({ unresolved, resolved: savedEntities.length }, 'Dropped unresolved entities');
    }
    
    // Step 4: Save facts/relationships
    logger.debug('Saving facts...');
    let factsCreated = 0;
    
    for (const fact of extractedFacts) {
      // Skip self-referencing facts
      if (fact.source === fact.target) {
        logger.debug({ source: fact.source }, 'Skipping fact - self-referencing');
        continue;
      }
      
      const sourceEntity = savedEntities.find(e => e.name === fact.source);
      const targetEntity = savedEntities.find(e => e.name === fact.target);
      
      if (!sourceEntity || !targetEntity) {
        logger.debug({ source: fact.source, target: fact.target }, 'Skipping fact - entity not found');
        continue;
      }
      
      // Check for existing similar fact
      const existingFact = await this.entityEdgeRepository.findSimilarFact(
        sourceEntity.uuid,
        targetEntity.uuid,
        fact.fact,
        groupId
      );
      
      if (existingFact) {
        logger.debug({ source: fact.source, target: fact.target }, 'Fact exists');
        continue;
      }
      
      // Create new fact with embedding
      const embedding = await this.embedderClient.embed(fact.fact);
      
      const newFact = {
        uuid: uuidv4(),
        source_node_uuid: sourceEntity.uuid,
        target_node_uuid: targetEntity.uuid,
        fact: fact.fact,
        group_id: groupId,
        episode_uuid: episode.uuid,
        created_at: new Date().toISOString(),
        invalid_at: null,
        fact_embedding: embedding
      };
      
      await this.entityEdgeRepository.create(newFact);
      factsCreated++;
      logger.debug({ source: fact.source, target: fact.target }, 'Fact created');
    }
    
    // Step 5: Link entities to episode
    logger.debug('Linking entities to episode...');
    for (const entity of savedEntities) {
      await this.entityNodeRepository.linkToEpisode(entity.uuid, episode.uuid);
    }
    
    logger.info({ entities: savedEntities.length, facts: factsCreated }, 'Episode processed');
    
    return {
      episode_uuid: episode.uuid,
      entities_created: savedEntities.length,
      facts_created: factsCreated,
      entities: savedEntities.map(e => ({ uuid: e.uuid, name: e.name })),
      message: 'Episode processed successfully'
    };
  }
}

export default EpisodeQueue;
