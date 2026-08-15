#!/usr/bin/env node
/**
 * Allan Memory MCP Server v2
 * Model Context Protocol server for Claude Code integration
 * 
 * Tools: register_project, remember, recall, relate, list, refresh
 * Key feature: Inline freshness on recall results
 */
const path = require('path');
const rootDir = path.resolve(__dirname, '..');

// Set log directory for MCP server
process.env.ALLAN_LOG_DIR = rootDir;

require('dotenv').config({ path: path.join(rootDir, '.env') });


const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} = require('@modelcontextprotocol/sdk/types.js');

// Import locator and logger after babel register
const Locator = require('./infrastructure/config/Locator').default;
const logger = require('./infrastructure/logger').default;
const MemoryTextSerializer = require('./interface/serializer/MemoryTextSerializer').default;

const textSerializer = new MemoryTextSerializer();

const server = new Server(
  {
    name: 'allan-memory',
    version: '2.0.0',
  },
  {
    capabilities: {
      tools: {},
    },
  }
);

// Define tools
server.setRequestHandler(ListToolsRequestSchema, async () => {
  return {
    tools: [
      {
        name: 'register_project',
        description: `Register a project for path resolution and freshness checking.
Call once per project before using refresh or freshness features.
Idempotent - call again to update project_root.

Example: register_project({ group_id: "my-app", project_root: "/Users/me/my-app" })`,
        inputSchema: {
          type: 'object',
          properties: {
            group_id: {
              type: 'string',
              description: 'Project identifier (kebab-case)',
            },
            project_root: {
              type: 'string',
              description: 'Absolute path to project root',
            },
            ignore_patterns: {
              type: 'array',
              items: { type: 'string' },
              description: 'Optional gitignore-style patterns',
            },
          },
          required: ['group_id', 'project_root'],
        },
      },
      {
        name: 'remember',
        description: `Store a memory with structured fields. Use liberally - default is to WRITE.

Required fields:
- type: file | func | api | arch | pattern | task | debug | note | index
- scope: identifier (e.g., "src/auth.js" or "UserService.login")
- content: the memory (max 5 lines, compressed)
- group_id: project name (kebab-case)

Optional:
- source_file: relative path for freshness tracking
- source_lines: [start, end] line numbers

Example:
  remember({
    group_id: "my-app",
    type: "func",
    scope: "AuthService.login",
    content: "func: login(email, pass) → User | validates creds, returns JWT",
    source_file: "src/services/auth.js",
    source_lines: [45, 89]
  })

WHEN TO REMEMBER:
- After reading a file → type: file
- After understanding a function → type: func
- After designing/planning → type: arch or note
- After debugging → type: debug (include root cause + fix)
- After completing a task → type: task (include gotchas)`,
        inputSchema: {
          type: 'object',
          properties: {
            group_id: {
              type: 'string',
              description: 'Project name (kebab-case)',
            },
            type: {
              type: 'string',
              enum: ['file', 'func', 'api', 'arch', 'pattern', 'task', 'debug', 'note', 'index'],
              description: 'Entity type',
            },
            scope: {
              type: 'string',
              description: 'Identifier: "src/auth.js" or "UserService.login"',
            },
            content: {
              type: 'string',
              description: 'The memory content (max 5 lines)',
            },
            source_file: {
              type: 'string',
              description: 'Optional: relative path for freshness',
            },
            source_lines: {
              type: 'array',
              items: { type: 'number' },
              description: 'Optional: [start, end] line numbers',
            },
          },
          required: ['group_id', 'type', 'scope', 'content'],
        },
      },
      {
        name: 'recall',
        description: `Search stored project memory. Returns compact text lines.

ALWAYS call this BEFORE grep, glob, or reading files.
Pre-stored knowledge beats re-exploration.

Output: one hit per block - "type  scope  [source_file[:lines]]  age  [marker]"
then the summary indented below it.

  2 hits · my-app

  func  AuthService.login  src/services/auth.js:45-89  3h
    login(email, pass) → User|null | validates creds, calls hashPass()

  file  src/config.js  2d  STALE → refresh({file_path:"src/config.js"})
    purpose: env config loader | exports: loadConfig()

Reading it:
- The bare duration (3h, 2d, 2mo) is how long ago the memory was written.
- No marker = fresh, trust it, don't re-read the file.
- STALE = the file changed since the memory was written. Run the refresh() call
  printed on the line, then trust it.
- GONE = the source file no longer exists; the memory describes moved or
  deleted code, so treat its path as wrong.
- When the query is not scoped to one group_id and hits span projects, results
  are split under "── project-name ──" headings. Use the project a hit came
  from as the group_id for follow-up calls.

Params:
- query: natural language or "type:scope" pattern
- group_id: project name (kebab-case)
- type: optional filter (file, func, api, etc.)
- freshness_filter: "any" (default) | "fresh_only" | "stale_only"
- limit: default 15`,
        inputSchema: {
          type: 'object',
          properties: {
            query: {
              type: 'string',
              description: 'Search query',
            },
            group_id: {
              type: 'string',
              description: 'Project name (kebab-case)',
            },
            type: {
              type: 'string',
              enum: ['file', 'func', 'api', 'arch', 'pattern', 'task', 'debug', 'note', 'index'],
              description: 'Optional type filter',
            },
            freshness_filter: {
              type: 'string',
              enum: ['any', 'fresh_only', 'stale_only'],
              description: 'Filter by freshness (default: any)',
            },
            limit: {
              type: 'number',
              description: 'Max results (default: 15)',
            },
          },
          required: ['query'],
        },
      },
      {
        name: 'relate',
        description: `Search relationships between entities.

Use after recall for context:
- "What calls AuthService.login?"
- "What depends on database?"
- "What does UserController use?"`,
        inputSchema: {
          type: 'object',
          properties: {
            query: {
              type: 'string',
              description: 'Query for relationships',
            },
            group_id: {
              type: 'string',
              description: 'Project name (kebab-case)',
            },
            limit: {
              type: 'number',
              description: 'Max results (default: 15)',
            },
          },
          required: ['query'],
        },
      },
      {
        name: 'list',
        description: `Enumerate stored entities by type. Cheap, deterministic query.

Use instead of memorizing what's been stored:
- "What files do I have for my-app?" → list({ group_id: "my-app", type: "file" })
- "What's been indexed?" → list({ group_id: "my-app" })

Output is grouped by type, one line per entity with a truncated summary:

  my-app · 12 stored

  file (2)
    src/services/auth.js
      purpose: auth service | exports: login(), logout() | deps: jwt, redis

Use recall() to get the full summary for anything this turns up.`,
        inputSchema: {
          type: 'object',
          properties: {
            group_id: {
              type: 'string',
              description: 'Project name (kebab-case)',
            },
            type: {
              type: 'string',
              enum: ['file', 'func', 'api', 'arch', 'pattern', 'task', 'debug', 'note', 'index'],
              description: 'Optional type filter',
            },
            limit: {
              type: 'number',
              description: 'Max results (default: 50)',
            },
            include_freshness: {
              type: 'boolean',
              description: 'Include freshness info (slower)',
            },
          },
          required: ['group_id'],
        },
      },
      {
        name: 'refresh',
        description: `Re-extract entities from a source file. Use when recall returns stale=true.

Reads the file, extracts entities via LLM, and syncs with graph:
- Creates new entities for new functions
- Updates existing entities if changed
- Marks removed entities as superseded

Requires: Call register_project first, or provide project_root.`,
        inputSchema: {
          type: 'object',
          properties: {
            file_path: {
              type: 'string',
              description: 'Relative path to the file',
            },
            group_id: {
              type: 'string',
              description: 'Project name (kebab-case)',
            },
            project_root: {
              type: 'string',
              description: 'Optional: override registered project_root',
            },
          },
          required: ['file_path', 'group_id'],
        },
      },
    ],
  };
});

// Handle tool calls
server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;
  const startTime = Date.now();
  
  logger.info({ tool: name, args: JSON.stringify(args).substring(0, 200) }, `MCP tool called: ${name}`);

  try {
    let result;
    // Set by tools that serialize to text, where the count can no longer be
    // recovered from the result itself
    let resultCount = null;

    switch (name) {
      case 'register_project': {
        const registerProject = Locator.get('RegisterProject');
        result = await registerProject.execute({
          group_id: args.group_id,
          project_root: args.project_root,
          ignore_patterns: args.ignore_patterns || [],
        });
        break;
      }

      case 'remember': {
        const rememberEntity = Locator.get('RememberEntity');
        result = await rememberEntity.execute({
          group_id: args.group_id,
          type: args.type,
          scope: args.scope,
          content: args.content,
          source_file: args.source_file,
          source_lines: args.source_lines,
        });
        break;
      }

      case 'recall': {
        const recallEntities = Locator.get('RecallEntities');
        const recallResults = await recallEntities.execute({
          query: args.query,
          group_id: args.group_id,
          type: args.type,
          freshness_filter: args.freshness_filter || 'any',
          limit: args.limit || 15,
        });

        // Cross-group hits are tagged inline by the serializer, so no wrapper notice
        resultCount = recallResults.length;
        result = textSerializer.recall(recallResults, { group_id: args.group_id });
        break;
      }

      case 'relate': {
        const relateEntities = Locator.get('RelateEntities');
        const relateResults = await relateEntities.execute({
          query: args.query,
          group_id: args.group_id,
          limit: args.limit || 15,
        });

        resultCount = relateResults.length;
        result = textSerializer.relate(relateResults, { group_id: args.group_id });
        break;
      }

      case 'list': {
        const listByType = Locator.get('ListByType');
        const listResult = await listByType.execute({
          group_id: args.group_id,
          type: args.type,
          limit: args.limit || 50,
          include_freshness: args.include_freshness || false,
        });

        resultCount = listResult.total;
        result = textSerializer.list(listResult);
        break;
      }

      case 'refresh': {
        const refreshFromFile = Locator.get('RefreshFromFile');
        result = await refreshFromFile.execute({
          file_path: args.file_path,
          group_id: args.group_id,
          project_root: args.project_root,
        });
        break;
      }

      // Removed: add_memory / search_nodes / search_facts.
      // Unadvertised since v2, and add_memory's episode extraction is what
      // shredded single facts into per-name `note` entities (one per npm
      // dependency, one per identifier). remember() is the only write path.

      case 'regenerate_file': {
        const regenerateFile = Locator.get('RegenerateFile');
        result = await regenerateFile.execute({
          file_path: args.file_path,
          project_root: args.project_root,
          group_id: args.group_id,
        });
        break;
      }

      default:
        throw new Error(`Unknown tool: ${name}`);
    }
    
    const duration = Date.now() - startTime;
    const count = resultCount !== null
      ? resultCount
      : (Array.isArray(result) ? result.length : 1);
    logger.info({ tool: name, duration, resultCount: count }, `MCP tool completed: ${name} (${duration}ms)`);
    
    return {
      content: [{ type: 'text', text: typeof result === 'string' ? result : JSON.stringify(result, null, 2) }],
    };
  } catch (error) {
    const duration = Date.now() - startTime;
    logger.error({ tool: name, error: error.message, duration }, `MCP tool error: ${name}`);
    return {
      content: [{ type: 'text', text: `Error: ${error.message}` }],
      isError: true,
    };
  }
});

// Start server
async function main() {
  try {
    // Initialize dependencies
    await Locator.init();
    
    logger.info('Allan Memory MCP server v2 starting...');
    
    // Start MCP server
    const transport = new StdioServerTransport();
    await server.connect(transport);
    
    logger.info('Allan Memory MCP server v2 connected via stdio');
    console.error('Allan Memory MCP server v2 started');
  } catch (error) {
    logger.error({ error: error.message }, 'Failed to start MCP server');
    console.error('Failed to start MCP server:', error);
    process.exit(1);
  }
}

main();
