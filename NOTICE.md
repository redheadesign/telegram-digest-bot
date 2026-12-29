# Distribution notes

Copyright © 2026 Telegram Digest contributors.

Telegram Digest is free software. You can redistribute it and modify it under the GNU General Public License as published by the Free Software Foundation, either version 3 or, at your option, any later version. It is distributed without any warranty, including the implied warranties of merchantability and fitness for a particular purpose. See [LICENSE](LICENSE) for the full text.

SPDX-License-Identifier: GPL-3.0-or-later

This repository ships source and build instructions. It does not ship a model, account, API subscription, login profile, Telegram conversation or prebuilt container.

## External components

The following components are fetched separately by the build or the test suite. Each keeps its own license.

| Component | Purpose | License |
| --- | --- | --- |
| [Postgres.js](https://github.com/porsager/postgres) | PostgreSQL client | Unlicense |
| [Temporal polyfill](https://github.com/js-temporal/temporal-polyfill) | Time zones and scheduling | ISC |
| [JSBI](https://github.com/GoogleChromeLabs/jsbi) | Integer arithmetic for the polyfill | Apache-2.0 |
| [PGlite](https://github.com/electric-sql/pglite) | Test database | Apache-2.0 |
| [Pillow](https://github.com/python-pillow/Pillow) | Image processing | MIT-CMU |
| [Codex CLI](https://github.com/openai/codex) | Optional ChatGPT generation path | Apache-2.0 |

The container recipes use official PostgreSQL, Node.js and Python base images. If you distribute compiled artifacts or images yourself, review the licenses and notice requirements of all bundled components and supply corresponding source when required. For this project's dependencies see [the npm lockfile](cloud/package-lock.json), [Pillow wheel hashes](docker/requirements.txt) and [the CLI installer](docker/fetch_cli.py).
