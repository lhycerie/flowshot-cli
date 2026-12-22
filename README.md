<p align="center">
  <img src="./assets/logo.png" alt="flowshot cli" width="250" />
</p>

<p align="justify">
  flowshot-cli automates multi-step web flows and captures retina screenshots, <code>.webm</code> demo videos, and visual diffs using your installed Chromium browser (Brave, Chrome, Edge, or Chromium). It uses <code>playwright-core</code> and does not download a browser.
</p>

| Light (`--theme light --frame window`) | Dark (`--theme dark --frame window`) | Element (`--frame gradient`) |
| --- | --- | --- |
| ![Light mode window showcase](./assets/showcase-light-window.png) | ![Dark mode window showcase](./assets/showcase-dark-window.png) | ![Gradient element showcase](./assets/showcase-gradient-element.png) |

## Requirements

- Node.js 22 or later
- Brave, Chrome, Edge, or Chromium

## Install

```bash
npm install -g flowshot-cli
```

Or use `npx flowshot-cli` without a global install.

## Quick start

Create a starter config, edit its URLs and selectors, then run it:

```bash
flowshot init
flowshot run
```

For a local static site:

```bash
flowshot run --serve ./dist
```

## Commands and options

| Command | Purpose |
| --- | --- |
| `flowshot init [path]` | Create a config, or record a flow interactively. |
| `flowshot run [config]` | Run flows and capture screenshots. |
| `flowshot record [config]` | Run flows and record `.webm` videos. |
| `flowshot webp <file-or-directory>` | Convert PNG or JPEG images to WebP. |
| `flowshot diff <baseline> <current>` | Compare images or screenshot directories. |

### `flowshot init [path]`

Create a starter config at `path` (defaults to `flowshot.config.json`). Use `--force` to overwrite it.

| Option | Description |
| --- | --- |
| `--record <url>` | Open a browser and record steps interactively. |
| `--serve <dir>` | Serve a local directory while recording. |
| `--browser <path>` | Use this browser executable while recording. |
| `--viewport <size>` | Set the recording viewport (`WxH` or a preset). |
| `--force` | Overwrite an existing config. |
| `--verbose` | Show full unexpected-error details. |

Example:

```bash
flowshot init --record http://localhost:3000
```

### `flowshot run [config]`

Run configured flows and save screenshots. The config defaults to `flowshot.config.json`.

| Option | Description |
| --- | --- |
| `--base-url <url>` | Base URL for relative `goto` steps. |
| `--serve <dir>` | Serve a local static site during the run. |
| `--group <name>` | Run one group only. |
| `--out <dir>` | Set the screenshot output directory. |
| `--viewport <list>` | Set comma-separated viewports: `WxH`, `desktop`, `laptop`, `tablet`, or `mobile`. |
| `--scale <number>` | Set device scale, greater than 0 and up to 4. |
| `--timeout <ms>` | Set the step timeout (1–600000 ms). |
| `--theme <light\|dark\|both>` | Set the emulated color scheme. |
| `--frame <none\|card\|window\|gradient>` | Add a frame around screenshots. |
| `--bg <hex\|none>` | Set or clear the frame background. |
| `--format <png\|webp\|both>` | Set screenshot format. |
| `--quality <1-100>` | Set WebP quality. |
| `--reduced-motion`, `--no-reduced-motion` | Enable or disable reduced-motion capture. |
| `--video`, `--no-video` | Enable or disable demo video recording. |
| `--gallery`, `--no-gallery` | Enable or disable the Markdown screenshot gallery. |
| `--headed` | Show the browser while the flow runs. |
| `--browser <path>` | Use this browser executable. |
| `--allow-config-browser` | Allow the config's `browser` field to select an executable. |
| `--allow-file-urls` | Allow `file://` navigation in `goto` steps. |
| `--dry-run` | Validate the config and show settings without launching a browser. |
| `--verbose` | Show full unexpected-error details. |

Example:

```bash
flowshot run --serve ./dist --viewport desktop,mobile --theme both --frame window --format webp --gallery
```

### `flowshot record [config]`

Run configured flows and record `.webm` demo videos. Accepts the same options as `flowshot run`.

```bash
flowshot record --serve ./dist --group checkout
```

### `flowshot webp <file-or-directory>`

Convert PNG or JPEG files to WebP. Directory conversion searches subdirectories too.

| Option | Description |
| --- | --- |
| `--out <dir>` | Write converted files to this directory. |
| `--quality <1-100>` | Set WebP quality. |
| `--browser <path>` | Use this browser executable. |
| `--allow-config-browser` | Allow the config's `browser` field to select an executable. |
| `--force` | Overwrite existing WebP files. |
| `--verbose` | Show full unexpected-error details. |

```bash
flowshot webp ./screenshots --quality 85 --out ./webp
```

### `flowshot diff <baseline> <current>`

Compare two images or directories of images. The command exits with an error when differences exceed the allowed percentage.

| Option | Description |
| --- | --- |
| `--out <dir>` | Write diff images to this directory. |
| `--threshold <0-1>` | Set per-pixel color tolerance (default: `0.1`). |
| `--max-diff <0-100>` | Allow this percentage of differing pixels (default: `0`). |
| `--report` | Write a `DIFF.md` report. |
| `--browser <path>` | Use this browser executable. |
| `--verbose` | Show full unexpected-error details. |

```bash
flowshot diff ./baseline ./current --out ./diffs --threshold 0.1 --report
```

## Config basics

Flows are grouped arrays of steps in `flowshot.config.json`. Common actions are `goto`, `fill`, `click`, `select`, `scroll`, `wait`, `waitForUrl`, and `screenshot`. See [flowshot.config.example.json](./flowshot.config.example.json) for a complete example.

Config values support environment placeholders such as `${ADMIN_EMAIL}` and `${ADMIN_PASSWORD:-example}`. Settings can also be provided as command options; command options take precedence over config values.

## Help and tests

| Option | Description |
| --- | --- |
| `-h`, `--help` | Show command help. |
| `-v`, `--version` | Show the installed version. |

```bash
flowshot --help
npm test
```

## License

MIT
