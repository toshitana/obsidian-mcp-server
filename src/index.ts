import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  Tool,
} from "@modelcontextprotocol/sdk/types.js";
import fs from "fs/promises";
import path from "path";
import { createHash } from "crypto";
import matter from "gray-matter";
import { RecursiveCharacterTextSplitter } from "langchain/text_splitter";
import { OpenAIEmbeddings } from "@langchain/openai";
import { Chroma } from "@langchain/community/vectorstores/chroma";
import { Document } from "@langchain/core/documents";
import chokidar from "chokidar";
import dotenv from "dotenv";
import { fileURLToPath } from "url";

// Get the directory of the current module
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Load environment variables from .env file in the project root
dotenv.config({ 
  path: path.join(__dirname, '..', '.env')
});

interface ObsidianDocument {
  path: string;
  content: string;
  metadata: Record<string, any>;
  lastModified: Date;
  contentHash: string;
}

interface EmbeddingCache {
  version: string;
  lastSync: string;
  files: Map<string, {
    lastModified: string;
    contentHash: string;
    docIds: string[];
  }>;
}

class ObsidianVaultManager {
  private vaultPath: string;
  private vectorStore: Chroma | null = null;
  private embeddings: OpenAIEmbeddings;
  private documents: Map<string, ObsidianDocument> = new Map();
  private textSplitter: RecursiveCharacterTextSplitter;
  private watcher: chokidar.FSWatcher | null = null;
  private embeddingCache: EmbeddingCache;
  private cacheFilePath: string;
  private chromaCollectionName: string = "obsidian_vault";
  private isInitialized: boolean = false;
  private initializationPromise: Promise<void> | null = null;

  constructor(vaultPath: string, openaiApiKey: string) {
    this.vaultPath = vaultPath;
    this.embeddings = new OpenAIEmbeddings({
      openAIApiKey: openaiApiKey,
      modelName: "text-embedding-3-small",
    });
    this.textSplitter = new RecursiveCharacterTextSplitter({
      chunkSize: 1000,
      chunkOverlap: 200,
    });
    this.cacheFilePath = path.join(vaultPath, ".embedding-cache.json");
    this.embeddingCache = {
      version: "1.0.0",
      lastSync: new Date().toISOString(),
      files: new Map(),
    };
  }

  async initialize(): Promise<void> {
    // Prevent multiple initializations
    if (this.isInitialized) {
      return;
    }
    
    // If initialization is in progress, wait for it
    if (this.initializationPromise) {
      return this.initializationPromise;
    }
    
    // Start initialization
    this.initializationPromise = this._doInitialize();
    await this.initializationPromise;
    this.isInitialized = true;
  }
  
  private async _doInitialize(): Promise<void> {
    // console.error("Initializing Obsidian Vault Manager with Chroma DB...");
    
    try {
      // Initialize Chroma vector store
      this.vectorStore = await Chroma.fromExistingCollection(
        this.embeddings,
        {
          collectionName: this.chromaCollectionName,
          url: process.env.CHROMA_URL || "http://localhost:8000",
        }
      );
    } catch (error) {
      // console.error("Creating new Chroma collection...");
      this.vectorStore = await Chroma.fromDocuments(
        [],
        this.embeddings,
        {
          collectionName: this.chromaCollectionName,
          url: process.env.CHROMA_URL || "http://localhost:8000",
        }
      );
    }

    try {
      await this.loadCache();
      
      // If we have a cache, only load and sync changed files
      if (this.embeddingCache.files.size > 0) {
        await this.loadChangedDocuments();
      } else {
        // First time initialization, load everything
        await this.loadAllDocuments();
      }
      
      await this.syncVectorStore();
      this.startWatching();
      await this.saveCache();
      // console.error(`Synced ${this.documents.size} documents with Chroma DB`);
    } catch (error: any) {
      // Log error but don't crash
      // console.error("Initialization error:", error.message);
      // Initialize with empty state if sync fails
      if (!this.vectorStore) {
        this.vectorStore = await Chroma.fromDocuments(
          [],
          this.embeddings,
          {
            collectionName: this.chromaCollectionName,
            url: process.env.CHROMA_URL || "http://localhost:8000",
          }
        );
      }
    }
  }

  private async loadCache(): Promise<void> {
    try {
      const cacheContent = await fs.readFile(this.cacheFilePath, "utf-8");
      const cacheData = JSON.parse(cacheContent);
      this.embeddingCache = {
        ...cacheData,
        files: new Map(Object.entries(cacheData.files)),
      };
      // console.error("Loaded embedding cache from disk");
    } catch (error) {
      // console.error("No existing cache found, starting fresh");
    }
  }

  private async saveCache(): Promise<void> {
    const cacheData = {
      ...this.embeddingCache,
      files: Object.fromEntries(this.embeddingCache.files),
    };
    await fs.writeFile(this.cacheFilePath, JSON.stringify(cacheData, null, 2), "utf-8");
  }

  private getContentHash(content: string): string {
    return createHash("sha256").update(content).digest("hex");
  }

  private generateDocumentId(filePath: string, chunkIndex: number): string {
    // Generate deterministic ID based on file path and chunk index
    // This ensures the same chunk always gets the same ID
    const baseId = `${filePath.replace(/[^a-zA-Z0-9]/g, '_')}_chunk_${chunkIndex}`;
    return createHash("md5").update(baseId).digest("hex");
  }

  private async loadAllDocuments(): Promise<void> {
    const files = await this.getAllMarkdownFiles(this.vaultPath);
    
    for (const file of files) {
      try {
        const content = await fs.readFile(file, "utf-8");
        const stats = await fs.stat(file);
        const relativePath = path.relative(this.vaultPath, file);
        
        // Parse frontmatter
        const { data: metadata, content: markdownContent } = matter(content);
        const contentHash = this.getContentHash(markdownContent);
        
        this.documents.set(relativePath, {
          path: relativePath,
          content: markdownContent,
          metadata,
          lastModified: stats.mtime,
          contentHash,
        });
      } catch (error) {
        // console.error(`Error loading document ${file}:`, error);
      }
    }
  }

  private async loadChangedDocuments(): Promise<void> {
    const files = await this.getAllMarkdownFiles(this.vaultPath);
    let loadedCount = 0;
    let skippedCount = 0;
    
    for (const file of files) {
      try {
        const stats = await fs.stat(file);
        const relativePath = path.relative(this.vaultPath, file);
        const cachedFile = this.embeddingCache.files.get(relativePath);
        
        // Check if file needs to be loaded
        if (cachedFile && 
            new Date(cachedFile.lastModified).getTime() >= stats.mtime.getTime()) {
          // File hasn't changed, skip loading content
          skippedCount++;
          continue;
        }
        
        // File is new or has been modified, load it
        const content = await fs.readFile(file, "utf-8");
        const { data: metadata, content: markdownContent } = matter(content);
        const contentHash = this.getContentHash(markdownContent);
        
        this.documents.set(relativePath, {
          path: relativePath,
          content: markdownContent,
          metadata,
          lastModified: stats.mtime,
          contentHash,
        });
        loadedCount++;
      } catch (error) {
        // console.error(`Error loading document ${file}:`, error);
      }
    }
    
    // Remove deleted files from documents
    for (const [filePath, ] of this.embeddingCache.files) {
      const fullPath = path.join(this.vaultPath, filePath);
      try {
        await fs.access(fullPath);
      } catch {
        // File no longer exists
        this.documents.delete(filePath);
      }
    }
    
    // console.error(`Loaded ${loadedCount} changed files, skipped ${skippedCount} unchanged files`);
  }

  private async getAllMarkdownFiles(dir: string): Promise<string[]> {
    const files: string[] = [];
    const entries = await fs.readdir(dir, { withFileTypes: true });

    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      
      // Skip hidden directories like .obsidian
      if (entry.name.startsWith(".")) continue;
      
      if (entry.isDirectory()) {
        files.push(...(await this.getAllMarkdownFiles(fullPath)));
      } else if (entry.isFile() && entry.name.endsWith(".md")) {
        files.push(fullPath);
      }
    }

    return files;
  }

  private async syncVectorStore(): Promise<void> {
    if (!this.vectorStore) return;

    const toUpdate: string[] = [];
    const toDelete: string[] = [];
    const processed = new Set<string>();

    // Check for updates and new files
    for (const [filePath, doc] of this.documents) {
      processed.add(filePath);
      const cachedFile = this.embeddingCache.files.get(filePath);
      
      if (!cachedFile || 
          cachedFile.contentHash !== doc.contentHash ||
          new Date(cachedFile.lastModified) < doc.lastModified) {
        toUpdate.push(filePath);
        
        // Delete old embeddings if they exist
        if (cachedFile?.docIds) {
          await this.vectorStore.delete({ ids: cachedFile.docIds });
        }
      }
    }

    // Check for deleted files
    for (const [filePath, cachedFile] of this.embeddingCache.files) {
      if (!processed.has(filePath)) {
        toDelete.push(filePath);
        if (cachedFile.docIds) {
          await this.vectorStore.delete({ ids: cachedFile.docIds });
        }
      }
    }

    // Update embeddings for changed files
    for (const filePath of toUpdate) {
      const doc = this.documents.get(filePath)!;
      const chunks = await this.textSplitter.splitText(doc.content);
      const documents: Document[] = [];
      const docIds: string[] = [];
      
      for (let i = 0; i < chunks.length; i++) {
        const docId = this.generateDocumentId(filePath, i);
        docIds.push(docId);
        documents.push(
          new Document({
            pageContent: chunks[i],
            metadata: {
              ...doc.metadata,
              filePath,
              chunkIndex: i,
              totalChunks: chunks.length,
              lastModified: doc.lastModified.toISOString(),
              id: docId,
            },
          })
        );
      }

      if (documents.length > 0) {
        try {
          await this.vectorStore.addDocuments(documents, { ids: docIds });
          
          // Update cache only if successful
          this.embeddingCache.files.set(filePath, {
            lastModified: doc.lastModified.toISOString(),
            contentHash: doc.contentHash,
            docIds,
          });
        } catch (error: any) {
          // Skip this file if it fails
          console.error(`Failed to add embeddings for ${filePath}:`, error.message);
        }
      }
    }

    // Remove deleted files from cache
    for (const filePath of toDelete) {
      this.embeddingCache.files.delete(filePath);
    }

    this.embeddingCache.lastSync = new Date().toISOString();
    
    // console.error(`Updated ${toUpdate.length} files, deleted ${toDelete.length} files`);
  }

  private startWatching(): void {
    this.watcher = chokidar.watch(path.join(this.vaultPath, "**/*.md"), {
      ignored: /(^|[\/\\])\../, // ignore dotfiles
      persistent: true,
      ignoreInitial: true,
    });

    this.watcher
      .on("add", async (filePath) => {
        // console.error(`File added: ${filePath}`);
        await this.updateDocument(filePath);
      })
      .on("change", async (filePath) => {
        // console.error(`File changed: ${filePath}`);
        await this.updateDocument(filePath);
      })
      .on("unlink", async (filePath) => {
        // console.error(`File removed: ${filePath}`);
        const relativePath = path.relative(this.vaultPath, filePath);
        
        // Delete from vector store
        const cachedFile = this.embeddingCache.files.get(relativePath);
        if (cachedFile?.docIds && this.vectorStore) {
          await this.vectorStore.delete({ ids: cachedFile.docIds });
        }
        
        // Remove from documents and cache
        this.documents.delete(relativePath);
        this.embeddingCache.files.delete(relativePath);
        await this.saveCache();
      });
  }

  private async updateDocument(filePath: string): Promise<void> {
    try {
      const content = await fs.readFile(filePath, "utf-8");
      const stats = await fs.stat(filePath);
      const relativePath = path.relative(this.vaultPath, filePath);
      
      const { data: metadata, content: markdownContent } = matter(content);
      const contentHash = this.getContentHash(markdownContent);
      
      this.documents.set(relativePath, {
        path: relativePath,
        content: markdownContent,
        metadata,
        lastModified: stats.mtime,
        contentHash,
      });

      // Only update this specific file in the vector store
      await this.updateSingleFileEmbedding(relativePath);
      await this.saveCache();
    } catch (error) {
      // console.error(`Error updating document ${filePath}:`, error);
    }
  }

  private async updateSingleFileEmbedding(filePath: string): Promise<void> {
    if (!this.vectorStore) return;
    
    const doc = this.documents.get(filePath);
    if (!doc) return;

    // Delete old embeddings
    const cachedFile = this.embeddingCache.files.get(filePath);
    if (cachedFile?.docIds) {
      await this.vectorStore.delete({ ids: cachedFile.docIds });
    }

    // Add new embeddings
    const chunks = await this.textSplitter.splitText(doc.content);
    const documents: Document[] = [];
    const docIds: string[] = [];
    
    for (let i = 0; i < chunks.length; i++) {
      const docId = this.generateDocumentId(filePath, i);
      docIds.push(docId);
      documents.push(
        new Document({
          pageContent: chunks[i],
          metadata: {
            ...doc.metadata,
            filePath,
            chunkIndex: i,
            totalChunks: chunks.length,
            lastModified: doc.lastModified.toISOString(),
            id: docId,
          },
        })
      );
    }

    if (documents.length > 0) {
      await this.vectorStore.addDocuments(documents, { ids: docIds });
      
      // Update cache
      this.embeddingCache.files.set(filePath, {
        lastModified: doc.lastModified.toISOString(),
        contentHash: doc.contentHash,
        docIds,
      });
    }
  }

  async search(query: string, k: number = 5): Promise<Array<{
    content: string;
    metadata: any;
    score: number;
  }>> {
    // Ensure initialization is complete
    await this.initialize();
    
    if (!this.vectorStore) {
      throw new Error("Vector store not initialized");
    }

    const results = await this.vectorStore.similaritySearchWithScore(query, k);
    
    return results.map(([doc, score]) => ({
      content: doc.pageContent,
      metadata: doc.metadata,
      score,
    }));
  }

  async resetDatabase(): Promise<{ deletedCount: number; reindexedCount: number }> {
    // console.error("Resetting Chroma database and cache...");
    
    try {
      // Delete the entire collection
      if (this.vectorStore) {
        await this.vectorStore.ensureCollection();
        // Delete all documents in the collection
        const allIds = Array.from(this.embeddingCache.files.values())
          .flatMap(file => file.docIds || []);
        
        if (allIds.length > 0) {
          await this.vectorStore.delete({ ids: allIds });
        }
      }
      
      const deletedCount = this.embeddingCache.files.size;
      
      // Clear the cache
      this.embeddingCache = {
        version: "1.0.0",
        lastSync: new Date().toISOString(),
        files: new Map(),
      };
      
      // Clear documents in memory
      this.documents.clear();
      
      // Delete cache file
      try {
        await fs.unlink(this.cacheFilePath);
      } catch {
        // Cache file might not exist, ignore error
      }
      
      // Reload all documents and rebuild index
      await this.loadAllDocuments();
      await this.syncVectorStore();
      await this.saveCache();
      
      return {
        deletedCount,
        reindexedCount: this.documents.size,
      };
    } catch (error: any) {
      throw new Error(`Failed to reset database: ${error.message}`);
    }
  }

  async addNote(title: string, content: string, tags: string[] = []): Promise<string> {
    // Ensure initialization is complete
    await this.initialize();
    
    const fileName = this.sanitizeFileName(title);
    const filePath = path.join(this.vaultPath, `${fileName}.md`);
    
    // Check if file already exists
    let finalPath = filePath;
    let counter = 1;
    while (await this.fileExists(finalPath)) {
      finalPath = path.join(this.vaultPath, `${fileName}-${counter}.md`);
      counter++;
    }

    // Create frontmatter
    const frontmatter = {
      title,
      created: new Date().toISOString(),
      tags,
      source: "mcp-server",
    };

    const fileContent = matter.stringify(content, frontmatter);
    
    await fs.writeFile(finalPath, fileContent, "utf-8");
    
    return path.relative(this.vaultPath, finalPath);
  }

  private sanitizeFileName(title: string): string {
    return title
      .replace(/[^a-z0-9\s\-\_\u3040-\u309f\u30a0-\u30ff\u4e00-\u9faf]/gi, "")
      .replace(/\s+/g, "-")
      .toLowerCase()
      .slice(0, 100);
  }

  private async fileExists(filePath: string): Promise<boolean> {
    try {
      await fs.access(filePath);
      return true;
    } catch {
      return false;
    }
  }

  async close(): Promise<void> {
    if (this.watcher) {
      await this.watcher.close();
    }
    await this.saveCache();
  }
}

class ObsidianMCPServer {
  private server: Server;
  private vaultManager: ObsidianVaultManager;

  constructor() {
    this.server = new Server(
      {
        name: "obsidian-vault-server",
        version: "1.0.0",
      },
      {
        capabilities: {
          tools: {},
        },
      }
    );

    const vaultPath = process.env.OBSIDIAN_VAULT_PATH || "./vault";
    const openaiApiKey = process.env.OPENAI_API_KEY || "";

    if (!openaiApiKey) {
      throw new Error("OPENAI_API_KEY environment variable is required");
    }

    this.vaultManager = new ObsidianVaultManager(vaultPath, openaiApiKey);
    this.setupHandlers();
  }

  private setupHandlers(): void {
    this.server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [
        {
          name: "search_vault",
          description: "Search Obsidian vault using semantic search (RAG)",
          inputSchema: {
            type: "object",
            properties: {
              query: {
                type: "string",
                description: "Search query",
              },
              max_results: {
                type: "number",
                description: "Maximum number of results to return",
                default: 5,
              },
            },
            required: ["query"],
          },
        },
        {
          name: "add_note",
          description: "Add a new note to the Obsidian vault with the current conversation summary",
          inputSchema: {
            type: "object",
            properties: {
              title: {
                type: "string",
                description: "Title of the note",
              },
              content: {
                type: "string",
                description: "Content of the note (markdown format)",
              },
              tags: {
                type: "array",
                items: {
                  type: "string",
                },
                description: "Tags for the note",
                default: [],
              },
            },
            required: ["title", "content"],
          },
        },
        {
          name: "list_recent_notes",
          description: "List recently modified notes in the vault",
          inputSchema: {
            type: "object",
            properties: {
              limit: {
                type: "number",
                description: "Number of notes to return",
                default: 10,
              },
            },
          },
        },
        {
          name: "reset_database",
          description: "Reset the vector database and reindex all notes. Use this when you need to clear inconsistencies or start fresh.",
          inputSchema: {
            type: "object",
            properties: {
              confirm: {
                type: "boolean",
                description: "Confirm that you want to reset the database",
              },
            },
            required: ["confirm"],
          },
        },
      ] as Tool[],
    }));

    this.server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const { name, arguments: args } = request.params;

      try {
        switch (name) {
          case "search_vault": {
            const { query, max_results = 5 } = args as any;
            const results = await this.vaultManager.search(query, max_results);
            
            return {
              content: [
                {
                  type: "text",
                  text: JSON.stringify(results, null, 2),
                },
              ],
            };
          }

          case "add_note": {
            const { title, content, tags = [] } = args as any;
            const filePath = await this.vaultManager.addNote(title, content, tags);
            
            return {
              content: [
                {
                  type: "text",
                  text: `Note added successfully: ${filePath}`,
                },
              ],
            };
          }

          case "list_recent_notes": {
            const { limit = 10 } = args as any;
            const allDocs = Array.from(this.vaultManager["documents"].values());
            
            const sortedDocs = allDocs
              .sort((a, b) => b.lastModified.getTime() - a.lastModified.getTime())
              .slice(0, limit);
            
            const result = sortedDocs.map(doc => ({
              path: doc.path,
              title: doc.metadata.title || path.basename(doc.path, ".md"),
              lastModified: doc.lastModified.toISOString(),
              tags: doc.metadata.tags || [],
            }));
            
            return {
              content: [
                {
                  type: "text",
                  text: JSON.stringify(result, null, 2),
                },
              ],
            };
          }

          case "reset_database": {
            const { confirm } = args as any;
            
            if (!confirm) {
              return {
                content: [
                  {
                    type: "text",
                    text: "Database reset cancelled. Please set confirm: true to proceed.",
                  },
                ],
              };
            }
            
            const result = await this.vaultManager.resetDatabase();
            
            return {
              content: [
                {
                  type: "text",
                  text: `Database reset successfully. Deleted ${result.deletedCount} cached files, reindexed ${result.reindexedCount} notes.`,
                },
              ],
            };
          }

          default:
            throw new Error(`Unknown tool: ${name}`);
        }
      } catch (error: any) {
        const errorMessage = error?.message || "An unknown error occurred";
        return {
          content: [
            {
              type: "text",
              text: `Error: ${errorMessage}`,
            },
          ],
          isError: true,
        };
      }
    });
  }

  async run(): Promise<void> {
    const transport = new StdioServerTransport();
    
    // Initialize vault manager in the background after MCP connection
    this.server.connect(transport).then(() => {
      // Initialize vault manager asynchronously after connection
      this.vaultManager.initialize().catch((error: any) => {
        // Log error but don't crash the server
        console.error("Failed to initialize vault manager:", error?.message || error);
      });
    });
    
    // console.error("Obsidian MCP Server running on stdio");
  }
}

// Main execution
if (import.meta.url === `file://${process.argv[1]}`) {
  const server = new ObsidianMCPServer();
  server.run().catch((error: any) => {
    console.error("Server error:", error?.message || error);
    process.exit(1);
  });
}