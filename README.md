# Heldout

Heldout is a desktop app for Claude Code, Codex and Antigravity. You talk to one Orchestrator, which queues bigger work for agents that you can watch and checks their results against written criteria.

[How Heldout learns](docs/learning.md) from work that goes wrong and from the preferences you save.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/diagrams/app-window-dark.svg">
  <img src="docs/diagrams/app-window-light.svg" alt="The app window. On the left, the agent tree: the Orchestrator, an agent in progress, an agent waiting for an answer from it, and a queued task with two open dependencies. In the middle, the chat with the Orchestrator. On the right, the viewer with a diff." width="440">
</picture>

## Get started

- Download the app for Mac or Linux from the [latest release](https://github.com/JayceBordelon/heldout/releases/latest).
- Follow the [install steps](docs/index.md#get-the-app) to check the download and set it up.
- Or [build it from source](desktop/README.md#local-builds).

## Documentation

- [User guides](https://fern-agent.com/docs): the app, agents, settings and your data.
- [How it works](https://fern-agent.com/docs/how-it-works/): an interactive diagram.
- [Contributing](CONTRIBUTING.md)
- [Design](DESIGN.md)
- [Privacy](docs/privacy.md)
- [Security](SECURITY.md)

## License

[MIT](LICENSE)
