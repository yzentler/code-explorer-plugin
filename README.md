# Code Explorer Plugin for Google Antigravity

Tree-structured, codebase-verified branching discussions inside Antigravity's side pane (and full-page sidebar), built as a 100% local MCP App plugin with zero external API keys or billing beyond your Antigravity subscription.

## Build & Test

```bash
npm --prefix server ci
npm --prefix ui ci
npm --prefix ui run build
npm --prefix server run build
npm --prefix server test
npm --prefix ui test
```

## Load Locally in Antigravity

```bash
ln -s /Users/yuvalzentler/Downloads/codeExplorerPlugin ~/.gemini/config/plugins/code-explorer
```

Antigravity discovers the plugin automatically without requiring a restart. Open **Code Explorer** from the side pane `+` menu or the sidebar.
