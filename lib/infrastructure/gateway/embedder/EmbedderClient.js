import OpenAI from 'openai';
import logger from '../../logger';

/**
 * Embedder Client - OpenAI-compatible embeddings
 * Works with Ollama, OpenAI, etc.
 */
class EmbedderClient {
  constructor() {
    this.client = null;
    this.model = process.env.EMBEDDER_MODEL || 'nomic-embed-text';
    this.dimensions = parseInt(process.env.EMBEDDER_DIMENSIONS || '768');
    // The configured width was never sent to the API, so it could silently
    // disagree with what the model actually returns (it did: 768 configured,
    // 1536 returned). Checked once on the first successful embed.
    this.dimensionsVerified = false;
    this.supportsDimensions = true;
  }
  
  /**
   * Initialize the Embedder client
   */
  async init() {
    const baseURL = process.env.EMBEDDER_API_URL || 'http://localhost:11434/v1';
    const apiKey = process.env.EMBEDDER_API_KEY || 'ollama';
    
    this.client = new OpenAI({
      baseURL,
      apiKey
    });
    
    logger.info({ baseURL, model: this.model, dimensions: this.dimensions }, 'Embedder Client initialized');
    return this;
  }
  
  /**
   * Generate embedding for a single text
   * @param {string} text - Text to embed
   * @returns {Array<number>} - Embedding vector
   */
  async embed(text) {
    if (!text || typeof text !== 'string') {
      throw new Error('Text is required for embedding');
    }
    
    // Truncate text if too long (most models have token limits)
    const truncatedText = text.substring(0, 8000);

    try {
      const response = await this.client.embeddings.create(
        this._params({ input: truncatedText })
      );

      const embedding = response.data[0]?.embedding || [];
      this._verifyDimensions(embedding);
      return embedding;
    } catch (error) {
      if (this._isDimensionsRejection(error)) return this.embed(text);

      logger.error({ err: error }, 'Embedding failed');
      // Never persist a zero vector. cosineSimilarity scores 0 for a zero-norm
      // vector AND for a length mismatch, so a fallback vector made an entity
      // permanently unfindable by vector search while looking like "no match".
      // An empty array is distinguishable, so `reembed` can repair it later,
      // and the write still succeeds - text search finds the entity meanwhile.
      return [];
    }
  }

  /**
   * Request params, with `dimensions` sent so the configured width and the
   * stored vectors cannot drift apart. Dropped automatically if the provider
   * rejects the parameter.
   */
  _params(extra) {
    const params = { model: this.model, ...extra };
    if (this.supportsDimensions && this.dimensions) {
      params.dimensions = this.dimensions;
    }
    return params;
  }

  _isDimensionsRejection(error) {
    if (!this.supportsDimensions || error?.status !== 400) return false;
    logger.warn(
      { model: this.model },
      'Embedder rejected the `dimensions` parameter; retrying without it'
    );
    this.supportsDimensions = false;
    return true;
  }

  /**
   * One-time check that the model returns the width we configured.
   */
  _verifyDimensions(embedding) {
    if (this.dimensionsVerified || !embedding.length) return;
    this.dimensionsVerified = true;

    if (embedding.length !== this.dimensions) {
      logger.error({
        model: this.model,
        configured: this.dimensions,
        returned: embedding.length
      }, 'EMBEDDER_DIMENSIONS does not match what the model returns - vector search will silently score 0 against vectors stored at the other width. Set EMBEDDER_DIMENSIONS to the returned value and re-embed.');
    }
  }
  
  /**
   * Generate embeddings for multiple texts
   * @param {Array<string>} texts - Array of texts to embed
   * @returns {Array<Array<number>>} - Array of embedding vectors
   */
  async embedBatch(texts) {
    if (!texts || !Array.isArray(texts) || texts.length === 0) {
      return [];
    }
    
    // Process in batches to avoid rate limits
    const batchSize = 10;
    const results = [];
    
    for (let i = 0; i < texts.length; i += batchSize) {
      const batch = texts.slice(i, i + batchSize);
      const truncatedBatch = batch.map(t => (t || '').substring(0, 8000));
      
      try {
        const response = await this.client.embeddings.create(
          this._params({ input: truncatedBatch })
        );

        const embeddings = response.data.map(d => d.embedding || []);
        if (embeddings.length) this._verifyDimensions(embeddings[0]);
        results.push(...embeddings);
      } catch (error) {
        if (this._isDimensionsRejection(error)) {
          i -= batchSize; // retry this batch without the parameter
          continue;
        }

        logger.error({ err: error }, 'Batch embedding failed');
        // Empty, never zeros - see embed() for why
        results.push(...batch.map(() => []));
      }
    }
    
    return results;
  }
  
  /**
   * Calculate cosine similarity between two vectors
   * @param {Array<number>} a - First vector
   * @param {Array<number>} b - Second vector
   * @returns {number} - Similarity score (0 to 1)
   */
  cosineSimilarity(a, b) {
    if (!a || !b || a.length !== b.length) {
      return 0;
    }
    
    let dotProduct = 0;
    let normA = 0;
    let normB = 0;
    
    for (let i = 0; i < a.length; i++) {
      dotProduct += a[i] * b[i];
      normA += a[i] * a[i];
      normB += b[i] * b[i];
    }
    
    if (normA === 0 || normB === 0) {
      return 0;
    }
    
    return dotProduct / (Math.sqrt(normA) * Math.sqrt(normB));
  }
  
  /**
   * Get embedding dimensions
   * @returns {number} - Embedding dimensions
   */
  getDimensions() {
    return this.dimensions;
  }
}

export default EmbedderClient;
