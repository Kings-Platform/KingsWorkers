# KingsWorkers

![JavaScript](https://img.shields.io/badge/language-JavaScript-blue?logo=javascript)
![Cloudflare Workers](https://img.shields.io/badge/Cloudflare_Workers-F38020?logo=cloudflare&logoColor=white)
[![License](https://img.shields.io/badge/license-GPL--3.0-brightgreen)](./LICENSE)

Small [Cloudflare Workers](https://developers.cloudflare.com/workers/) (webhooks, bridges, endpoints)
that any project can use. Each one has its own folder, version and deploy.

## Requirements

Node.js 24, and a Cloudflare account to deploy.

## Use a worker

```bash
git clone https://github.com/Kings-Platform/KingsWorkers.git
cd KingsWorkers/workers/webhook-dispatch

# Run the tests
npm test

# Install Wrangler and sign in to your Cloudflare account
npm install
npx wrangler login
```

Then set its secrets and deploy it, as in [its setup](workers/webhook-dispatch/README.md#setup).

## Workers

| Worker | What it does |
|---|---|
| [webhook-dispatch](workers/webhook-dispatch/README.md) | Starts GitHub workflows from any webhook |

The current version of each one is in [RELEASES.md](RELEASES.md).
To add one, see [CONTRIBUTING.md](CONTRIBUTING.md).

## Author

<table>
    <tr>
        <td align="center">
            <a href="https://github.com/Gui25Reis">
                <img src="https://avatars1.githubusercontent.com/u/48360732" width="100px;" alt="Gui Reis's profile picture at GitHub"/><br>
                <sub>
                    <b>Gui Reis</b>
                </sub>
            </a>
        </td>
    </tr>
</table>
