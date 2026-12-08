# pi-bro

A [Pi](https://github.com/earendil-works/pi-mono) extension for when the last answer made you think: “bro, what?”

`/bro` opens a separate, scrollable overlay and re-explains the relevant conversation context in plain language. The side session has no tools, does not alter the main conversation, and keeps exact facts such as paths, commands, filenames, numbers, URLs, names, statuses, and decisions.

## Features

- Re-explains the latest substantive assistant response by default
- Accepts a scope or focus, such as `last 3`, `the plan`, or `the errors`
- Streams the answer into a dedicated overlay
- Uses a separate model and in-memory side session
- Preserves the source language
- Provides keyboard and mouse scrolling

## Install

Review the source before installing; Pi extensions execute with your user permissions.

```sh
pi install git:github.com/ygncode/pi-bro
```

Then restart Pi or run `/reload`.

> The unscoped npm package `pi-bro` belongs to another project. Install this extension from the GitHub URL above.

To try it without installing:

```sh
pi -e git:github.com/ygncode/pi-bro
```

## Usage

```text
/bro
/bro last 3
/bro explain the overall session
/bro summarize the plan
/bro focus on the errors
```

With no arguments, `/bro` re-explains the most recent substantive assistant message. The `/bro` request itself is excluded from conversation counts such as `last 3`.

### Model configuration

The default side-session model is:

```text
opencode-go/deepseek-v4-pro
```

View or change it with:

```text
/bro model
/bro model provider/model-id
```

The selected model must already be available and authenticated in Pi. The setting is stored in `~/.pi/agent/bro.json` (or the active Pi agent directory):

```json
{
  "model": "opencode-go/deepseek-v4-pro"
}
```

A package that bundles pi-bro, for example as a git submodule, can keep the setting in its own folder instead. If an `automation.json` exists anywhere from pi-bro's folder up to the root of the git repository that contains it, pi-bro reads the `bro` section of that file and ignores `bro.json`:

```json
{
  "bro": {
    "model": "opencode-go/deepseek-v4-pro"
  }
}
```

`/bro model provider/model-id` writes to whichever file is in use. In `automation.json` it changes only `bro.model` and keeps every other setting in the file.

## Overlay controls

| Key | Action |
| --- | --- |
| `↑` / `↓`, `j` / `k` | Scroll one line |
| `PgUp` / `PgDn` | Scroll one page |
| `Home` / `End` | Jump to start/end |
| Mouse wheel | Scroll |
| `Enter` / `Esc` | Close |

Closing while generation is in progress cancels the side session.

## How it works

The extension builds the active main-session context, starts an in-memory `AgentSession` with no tools, and sends the selected model a strict plain-language system prompt. The generated explanation is displayed in an overlay and is not appended to the main conversation.

## Development

Requires Node.js and npm.

```sh
npm install
npm run check
```

For a local Pi smoke test:

```sh
pi -e ./index.ts
```

## License

[MIT](LICENSE)
