import * as os from 'node:os';
import * as path from 'node:path';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createExplorerServer } from './tools.js';

function parseCliArgs(argv: string[]): { dataDir: string; workspaceRoot?: string } {
  let dataDir = path.join(os.homedir(), '.gemini', 'code-explorer-data');
  let workspaceRoot: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--data-dir=')) {
      dataDir = arg.slice('--data-dir='.length);
    } else if (arg === '--data-dir' && argv[i + 1]) {
      dataDir = argv[++i];
    } else if (arg.startsWith('--workspace-root=')) {
      workspaceRoot = arg.slice('--workspace-root='.length);
    } else if (arg === '--workspace-root' && argv[i + 1]) {
      workspaceRoot = argv[++i];
    }
  }

  return { dataDir, workspaceRoot };
}

async function main() {
  const { dataDir, workspaceRoot } = parseCliArgs(process.argv.slice(2));
  const { mcpServer } = createExplorerServer({
    dataDir,
    workspaceRootArg: workspaceRoot,
  });

  const transport = new StdioServerTransport();
  await mcpServer.connect(transport);
}

main().catch((err) => {
  console.error('code-explorer server fatal error:', err);
  process.exit(1);
});
