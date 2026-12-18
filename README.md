# deye-ecoflow-plug-orchestrator

Turns EcoFlow Smart Plugs **on when the grid is up** and **off during an outage**, using the grid voltage your Deye inverter reports to Deye Cloud. It can post to Telegram whenever plugs switch.

## How it works

Every 5 minutes the service:

At startup it checks each connection once, read-only, and logs `OK` or `FAIL` for each step: the Deye Cloud token, the plant (inverter and logger online), each plug's connection, and each plug's current state (`UP`, `DOWN` or `UNKNOWN`). Problems are also posted to Telegram. Then, every poll, it:

1. Reads the grid voltage from Deye Cloud.
2. Decides the grid state: **GRID_ON** if every configured voltage is at or above `GRID_ON_MIN_VOLTS`, **GRID_OFF** if every voltage is at or below `GRID_OFF_MAX_VOLTS`, otherwise **UNKNOWN**. Stale, missing or odd readings and request errors are also UNKNOWN, and the plugs are left alone.
3. Reads each plug over Matter on your LAN and switches it only if needed. After a timeout or connection error, the service drops that plug's Matter session and reconnects on the next poll with known grid status. The saved pairing is reused.
4. Optionally posts one Telegram message listing the plugs that switched.

It's one Node.js 24 process in TypeScript (run directly, no build step) with one dependency, [matter.js](https://github.com/matter-js/matter.js/tree/v0.18.1).

## Setup (Docker Desktop on a Mac)

1. `.env` lists every setting and is committed with the private values (🔒) empty. Run `chmod 600 .env`. The repository is public, so never commit `.env` once it holds your values.
2. Fill in the private values in `.env`: Deye ([Deye setup](#deye-setup)), plug addresses and names, and optionally Telegram ([Telegram](#telegram)). Reserve the plugs' IP addresses in your router.
3. Pair the plugs ([Pair plugs](#pair-plugs)), or copy an existing `matter-data/` folder into the project.
4. Allow Docker Desktop under **System Settings → Privacy & Security → Local Network**.
5. Start it:
   ```sh
   docker compose up -d --build
   docker compose logs -f orchestrator
   ```
   The first start logs `Imported saved Matter controller data`. Every start then logs the startup checks (for example `Deye Cloud API token fetch: OK`), followed by a `GRID_ON` or `GRID_OFF` line every poll.

| Task | Command |
| --- | --- |
| Apply code changes | `docker compose up -d --build` |
| Apply settings changes | `docker compose up -d --force-recreate` |
| Check health | `docker compose ps` |
| Stop | `docker compose down`. Never use `down -v`: it deletes the Matter credentials. |

**For an always-on Mac:** in System Settings, turn on **Start up automatically after a power failure**, **Prevent automatic sleeping**, and automatic login. In Docker Desktop, turn on **Start when you sign in**. On Linux, use `DOCKER_NETWORK_MODE=host` instead of plug addresses.

## Deye setup

1. Create an app in the [DeyeCloud Developer Portal](https://developer.deyecloud.com/api) and put its App ID and App Secret, plus your Deye account email and password, in `.env`. Change `DEYE_API_URL` if your region differs.
2. Set `DEYE_DEVICE_SN` to the inverter's serial number.
3. In the [API docs](https://eu1-developer.deyecloud.com/v2/api-docs), call `POST /v1.0/device/latest` with `{"deviceList":["YOUR_SERIAL"],"deviceType":"INVERTER"}`. Copy the `key` of the grid **input** voltage into `DEYE_GRID_VOLTAGE_KEYS` (list every phase for three-phase).
4. Check the thresholds against real readings with the grid on and off. The defaults (`180` V on, `20` V off) suit a 230 V grid.

## Pair plugs

Pairing needs the controller on the plugs' LAN, so run it natively on the Mac (Docker Desktop can't discover unpaired plugs). Add each plug to Wi-Fi in the EcoFlow app first.

1. Choose a decimal ID per plug and list them in `MATTER_NODE_IDS`.
2. Open the pairing window for **one** plug: hold its button about 3 s until the LED flashes blue and use the label code, or get a sharing code from its current controller (Apple Home: **Accessory Settings → Turn On Pairing Mode**).
3. Set `MATTER_PAIRING=<node-id>:<code>` in `.env` and run:
   ```sh
   npm ci
   MATTER_STORAGE_PATH="$PWD/matter-data" npm start
   ```
   Wait for `Matter node … commissioned`, then remove `MATTER_PAIRING` and repeat for the next plug.

Run only **one** controller per Matter store: stop Docker before running natively, and the other way round.

## Telegram

When plugs switch, the service posts one message per poll, listing only the plugs that changed:

```text
🔴 Grid OFF:
 - Bedroom 🔴
 - Kitchen 🔴
```

Messages are sent after switching, so Telegram never delays the plugs. A failed message is logged and not retried.

Problems found by the startup checks are posted too: one message for a failed Deye token or plant check, and one listing every plug that is not reachable or reports an UNKNOWN state:

```text
⚠️ EcoFlow SmartPlug startup check failed:
 - Kitchen: not reachable (no response within 15 s)
```

1. Message [@BotFather](https://t.me/BotFather), send `/newbot`, and copy the token.
2. Create a channel and add the bot as an **administrator** that can post messages.
3. The chat ID is `@channelname` for a public channel. For a private one, post a message, open `https://api.telegram.org/bot<TOKEN>/getUpdates`, and copy the `"chat":{"id":-100…}` value.
4. Set `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` in `.env` and run `docker compose up -d --force-recreate`.

## Health check

The service never stops by itself. Docker marks it **unhealthy** only after 3 polls in a row where Deye rejects the login, or where a plug doesn't answer (for example after its IP changed). The log shows one `Unhealthy: …` line when a problem starts and one `Recovered: …` line when it clears.

## Matter data

`matter-data/` holds the fabric credentials and plug identities. Keep it private and never commit it. The pairing lasts for years; it only ends if a plug is reset or its connection to this controller is removed.

- Docker keeps the live copy in a named volume and imports `./matter-data` (mounted read-only) only when the volume is empty.
- To move hosts: stop the controller, copy the project (including your filled-in `.env`) and `matter-data/`, then run `docker compose up -d --build`.
- If Docker started without the data (`node is not commissioned`), set `MATTER_STORAGE_PATH=/data/matter-restored` and rebuild to import into a fresh path.
- After pairing from inside Docker, back up the volume. The archive holds the credentials, so keep it private:
  ```sh
  docker run --rm -v deye-ecoflow-plug-orchestrator_matter-data:/data -v "$PWD":/out \
    node:24-bookworm-slim tar czf /out/matter-volume-backup.tgz -C /data matter
  ```

## Configuration

`.env` lists every setting and is committed with the private values (🔒) empty. Fill them in only in your local copy and never commit them. Log timestamps use `TZ=Europe/Kyiv` (set in `docker-compose.yml`).

| Variable | Purpose |
| --- | --- |
| `DEYE_API_URL` | Regional Deye API origin (HTTPS). |
| `DEYE_APP_ID`, `DEYE_APP_SECRET` 🔒 | Developer app credentials. |
| `DEYE_EMAIL`, `DEYE_PASSWORD` 🔒 | Deye account. Single-quote passwords that contain `$`. |
| `DEYE_DEVICE_SN` 🔒 | Inverter serial number. |
| `DEYE_GRID_VOLTAGE_KEYS` | Comma-separated grid voltage keys. |
| `GRID_ON_MIN_VOLTS`, `GRID_OFF_MAX_VOLTS` | Voltage thresholds. |
| `POLL_INTERVAL_SECONDS` | Polling interval. |
| `TELEMETRY_MAX_AGE_SECONDS` | Older readings are UNKNOWN. |
| `REQUEST_TIMEOUT_SECONDS` | Timeout per Deye or Telegram request. |
| `MATTER_NODE_IDS` | Comma-separated plug node IDs. |
| `MATTER_NODE_NAMES` 🔒 | Optional plug names for Telegram: `id=name,...`. |
| `MATTER_NODE_IPV4_ADDRESSES` 🔒 | Plug addresses for Docker Desktop: `id=IPv4:port,...`. |
| `MATTER_PAIRING` 🔒 | One plug to pair at startup: `id:code`. Remove after pairing. |
| `DOCKER_NETWORK_MODE` | `bridge` on Docker Desktop, `host` on Linux. |
| `MATTER_STORAGE_PATH` | Absolute path to the Matter store (`/data/matter` in Docker). |
| `MATTER_COMMISSIONING_TIMEOUT_SECONDS` | Pairing discovery timeout. |
| `MATTER_OPERATION_TIMEOUT_SECONDS` | Deadline for each plug read and command. |
| `MATTER_MDNS_NETWORK_INTERFACE` | Optional mDNS interface on multi-interface hosts. |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` 🔒 | Optional Telegram notifications. Set both or neither. |
| `LOG_LEVEL` | `INFO`, `WARN`, or `ERROR`. |

## Limits

- Outage detection needs the Deye logger, internet, router, Mac and plugs to stay powered. Without fresh readings the state is UNKNOWN and the plugs stay as they are.
- Docker Desktop uses the IPv4 addresses in `MATTER_NODE_IPV4_ADDRESSES` for direct connections. Reserve those addresses in your router so they stay valid after the plugs reconnect to Wi-Fi.
- Pairing needs plugs already on Wi-Fi. It checks the setup code and device credentials, but not the public certification ledger.

## Development

```sh
npm ci
npm run typecheck   # tsc, strict
npm test            # unit tests, no network
npm run lint
```
