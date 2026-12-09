import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { expect, it } from 'vitest';
import { drivenAdapterIntegrationTests } from '@wallpaperdb/factory-test-fixtures/tags';
import { fileMcpAuthorization, t3Metadata } from '../src/index.js';

it.each(['running', 'hibernating'])(
  'translates installed metadata-only MCP %s state, paginates, and rejects cursor loops',
  drivenAdapterIntegrationTests,
  async (status) => {
    const directory = await mkdtemp(join(tmpdir(), 'factory-t3-metadata-'));
    try {
      const binary = join(directory, 't3');
      await writeFile(join(directory, 'auth'), 'controlled-only', { mode: 0o600 });
      await writeFile(
        binary,
        `#!/usr/bin/env node
const [command,tool,input] = process.argv.slice(2);
if(command !== 'acp-mcp-call') process.exit(1);
const args = JSON.parse(input);
let value;
if(tool === 't3_environment_read') value = {environmentId:'installed-environment',preferences:{secret:'must not persist'}};
else if(tool === 't3_thread_list' && args.projectId === 'project' && args.includeSubagents === false && args.limit === 100) value = args.cursor === 0 ? {threads:[{threadId:'mcp:t/1',title:'Issue648 is not evidence',status:'${status}',createdAt:'2026-11-01T00:00:00.000Z',updatedAt:'2026-11-06T00:00:00.000Z',pullRequests:[{repository:'rafaeltab/wallpaperdb',number:672,url:'https://github.com/rafaeltab/wallpaperdb/pull/672'}],conversation:'do not persist'}],nextCursor:1} : {threads:[{threadId:'legacy',title:'Older incomplete metadata',status:'idle',linkedPullRequest:null}],nextCursor:null};
else process.exit(2);
console.log(JSON.stringify({structuredContent:value}));
`
      );
      await chmod(binary, 0o700);
      const source = t3Metadata({
        binary,
        project: directory,
        projectId: 'project',
        mcpEndpoint: 'http://127.0.0.1:1/mcp',
        mcpAuthorization: fileMcpAuthorization(join(directory, 'auth')),
      });
      const facts = await Effect.runPromise(source.read());
      expect(facts).toEqual({
        environmentId: 'installed-environment',
        projectId: 'project',
        threads: [
          {
            threadId: 'mcp:t/1',
            title: 'Issue648 is not evidence',
            status,
            createdAt: '2026-11-01T00:00:00.000Z',
            updatedAt: '2026-11-06T00:00:00.000Z',
            branch: null,
            worktree: null,
            pullRequests: [
              {
                repository: 'rafaeltab/wallpaperdb',
                number: 672,
                url: 'https://github.com/rafaeltab/wallpaperdb/pull/672',
              },
            ],
          },
          {
            threadId: 'legacy',
            title: 'Older incomplete metadata',
            status: 'idle',
            branch: null,
            worktree: null,
            createdAt: null,
            updatedAt: null,
            pullRequests: [],
          },
        ],
      });

      await writeFile(
        binary,
        "#!/usr/bin/env node\nconsole.log(JSON.stringify({structuredContent:process.argv[3] === 't3_environment_read' ? {environmentId:'e'} : {threads:[],nextCursor:0}}));"
      );
      expect((await Effect.runPromise(Effect.exit(source.read())))._tag).toBe('Failure');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
);
