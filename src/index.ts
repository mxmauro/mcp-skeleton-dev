#!/usr/bin/env node

import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import * as z from 'zod/v4';

const DOCS_URL = 'https://www.skeleton.dev/llms-full.txt';
const CACHE_TTL_MS = 60 * 60 * 1000;
const MAX_RESULT_CHARS = 12_000;

let cachedDocument: { text: string; fetchedAt: number } | undefined;

type Section = { title: string; content: string };

async function loadDocs(forceRefresh = false): Promise<{ text: string; source: 'network' | 'cache' }> {
  if (!forceRefresh && cachedDocument && Date.now() - cachedDocument.fetchedAt < CACHE_TTL_MS) {
    return { text: cachedDocument.text, source: 'cache' };
  }

  try {
    const response = await fetch(DOCS_URL, {
      headers: { Accept: 'text/plain', 'User-Agent': 'skeleton-svelte-mcp/0.1' },
      signal: AbortSignal.timeout(15_000)
    });
    if (!response.ok) throw new Error(`Skeleton returned HTTP ${response.status}`);
    const text = await response.text();
    if (!text.trim()) throw new Error('Skeleton returned an empty document');
    cachedDocument = { text, fetchedAt: Date.now() };
    return { text, source: 'network' };
  } catch (error) {
    if (cachedDocument) return { text: cachedDocument.text, source: 'cache' };
    throw new Error(`Could not retrieve Skeleton documentation: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function sections(text: string): Section[] {
  const matches = [...text.matchAll(/(?:^|\n)#\s+(.+?)(?=\n|$)/g)];
  if (!matches.length) return [{ title: 'Skeleton documentation', content: text }];
  return matches.map((match, index) => ({
    title: match[1].trim(),
    content: text.slice(match.index!, matches[index + 1]?.index ?? text.length).trim()
  }));
}

function normalise(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function clip(text: string, maxChars = MAX_RESULT_CHARS): string {
  return text.length <= maxChars ? text : `${text.slice(0, maxChars)}\n\n[Truncated — narrow the query or use get_skeleton_section.]`;
}

function findSections(document: string, query: string, limit: number): Section[] {
  const words = normalise(query).split(' ').filter((word) => word.length > 1);
  const scored = sections(document)
    .map((section) => {
      const haystack = normalise(section.content);
      const score = words.reduce((total, word) => total + (haystack.match(new RegExp(`\\b${word}`, 'g'))?.length ?? 0), 0);
      return { section, score };
    })
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score || a.section.title.localeCompare(b.section.title));
  return scored.slice(0, limit).map(({ section }) => section);
}

function textResult(text: string) {
  return { content: [{ type: 'text' as const, text }] };
}

function createServer() {
  const server = new McpServer(
    { name: 'skeleton-svelte', version: '0.1.0' },
    {
      instructions:
        'Use search_skeleton_docs before implementing an unfamiliar Skeleton feature. Prefer Svelte examples and @skeletonlabs/skeleton-svelte imports. The documentation is fetched from Skeleton’s official llms-full.txt and cached for one hour.'
    }
  );

  server.registerTool(
    'search_skeleton_docs',
    {
      title: 'Search Skeleton documentation',
      description: 'Searches the official Skeleton documentation and returns the most relevant top-level sections. Use for Svelte components, Tailwind utility classes, themes, installation, or APIs.',
      inputSchema: z.object({
        query: z.string().min(2).describe('What you need to learn, e.g. "Svelte dialog controlled state"'),
        limit: z.number().int().min(1).max(8).default(3).describe('Maximum matching sections to return')
      })
    },
    async ({ query, limit }) => {
      const { text, source } = await loadDocs();
      const matches = findSections(text, query, limit);
      if (!matches.length) return textResult(`No sections matched “${query}”. Try broader component or design-system terminology.`);
      const result = matches.map((section) => `# ${section.title}\n\n${clip(section.content, Math.floor(MAX_RESULT_CHARS / matches.length))}`).join('\n\n---\n\n');
      return textResult(`Source: ${DOCS_URL} (${source})\n\n${result}`);
    }
  );

  server.registerTool(
    'get_skeleton_section',
    {
      title: 'Get a Skeleton documentation section',
      description: 'Returns a specific official Skeleton documentation section by its top-level title, such as "Accordion", "Installation", or "Themes".',
      inputSchema: z.object({
        title: z.string().min(1).describe('Top-level documentation title; matching is case-insensitive')
      })
    },
    async ({ title }) => {
      const { text, source } = await loadDocs();
      const wanted = normalise(title);
      const match = sections(text).find((section) => normalise(section.title) === wanted)
        ?? sections(text).find((section) => normalise(section.title).includes(wanted));
      if (!match) return textResult(`No top-level section named “${title}” was found. Call search_skeleton_docs to discover the relevant title.`);
      return textResult(`Source: ${DOCS_URL} (${source})\n\n${clip(match.content)}`);
    }
  );

  server.registerTool(
    'skeleton_svelte_guidance',
    {
      title: 'Get Svelte-oriented Skeleton guidance',
      description: 'Finds the official Skeleton documentation most relevant to a Svelte UI task and returns implementation-oriented excerpts. This does not generate unverified APIs.',
      inputSchema: z.object({
        task: z.string().min(3).describe('Describe the UI task, e.g. "accessible modal with controlled open state"')
      })
    },
    async ({ task }) => {
      const { text, source } = await loadDocs();
      const matches = findSections(text, `${task} svelte`, 3);
      const excerpts = matches.length ? matches : findSections(text, task, 3);
      if (!excerpts.length) return textResult(`No guidance matched “${task}”. Use search_skeleton_docs with a component name or consult the full resource.`);
      const result = excerpts.map((section) => `## ${section.title}\n\n${clip(section.content, 4_000)}`).join('\n\n---\n\n');
      return textResult(`Svelte-focused official Skeleton excerpts for: ${task}\nSource: ${DOCS_URL} (${source})\n\n${result}`);
    }
  );

  server.registerResource(
    'skeleton-full-documentation',
    'skeleton://documentation/full',
    { title: 'Official Skeleton documentation', description: 'The current official Skeleton llms-full.txt document.', mimeType: 'text/plain' },
    async () => {
      const { text } = await loadDocs();
      return { contents: [{ uri: 'skeleton://documentation/full', mimeType: 'text/plain', text }] };
    }
  );

  return server;
}

serveStdio(createServer);
