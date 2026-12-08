<p align="center">
  <img src="assets/banner.svg" alt="OpenBot — Self-hosted organisation companion" width="100%">
</p>

# OpenBot

A self-hosted assistant for your team's documents and marketing assets. Use it in a browser, Slack, or Discord.

- **Find and verify answers.** Search documents and approved assets, then see which files the assistant used.
- **Control access.** Set team roles, verify Discord users with company email or administrator approval, and keep each user's personal memory and private files separate.
- **Add tools when you need them.** Run Bash or Python in a Docker sandbox, extract text and media metadata, or connect authorised tools through MCP, including Composio.

## Quick start

You need **Node.js 24+** and a running model endpoint. This example uses [Ollama with `qwen3:8b`](https://ollama.com/library/qwen3:8b). With Ollama running, fetch it once with `ollama pull qwen3:8b`. Allow extra time for the initial model download. Docker is optional.

```bash
git clone https://github.com/MegaPanchamZ/opencode-bot.git
cd opencode-bot
npm ci
npm run cli -- user:add example alice admin
MODEL_BACKEND=compatible npm start
```

1. Open [http://127.0.0.1:3000](http://127.0.0.1:3000), paste the printed `token` into **Access token**, and click **Connect**.
2. Upload a Markdown or text file under **Documents and assets**.
3. Ask a question about it under **Ask** and check **Sources and activity**.

## Set up more

- [Use OpenCode or a different model endpoint](docs/setup.md#2-start-the-app-with-a-model-backend)
- [Connect Slack or Discord](docs/setup.md#slack-and-discord)
- [Enable Docker for code execution, PDFs, and media](docs/setup.md#documents-media-and-optional-sandbox)
- [Connect Composio or another MCP server](docs/setup.md#optional-mcp-and-scoped-composio)
- [Configure Discord user verification](docs/setup.md#discord-self-service-verification)
- [Manage roles and users](docs/setup.md#roles-cli-and-http-api)
- [Deploy and configure the server](docs/setup.md#deployment-and-configuration)

Run `npm run check` for the typecheck and tests. See the [full test instructions](docs/setup.md#verification) for the build and Docker checks.

[MIT licensed](LICENSE). Hosting and optional third-party services may have their own costs.
