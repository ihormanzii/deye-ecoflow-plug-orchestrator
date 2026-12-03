# deye-ecoflow-plug-orchestrator

Turns EcoFlow Smart Plugs **on when the grid is up** and **off during an outage**, based on the grid voltage your Deye inverter reports to Deye Cloud.

## How it works

Every 5 minutes (configurable) the service:

1. Reads the latest grid-input voltage from Deye Cloud.
2. Decides the grid state:
   - **GRID_ON**: every configured voltage is at or above `GRID_ON_MIN_VOLTS`.
   - **GRID_OFF**: every configured voltage is at or below `GRID_OFF_MAX_VOLTS`.
   - **UNKNOWN**: anything else (in-between or mixed-phase voltages, missing, duplicate or stale readings, the inverter offline, request errors). The plugs are left alone.
3. Reads each plug's relay over Matter on your LAN and sends a command only if it needs to change. A plug that can't be reached is retried on the next poll.
4. Optionally posts one Telegram message listing the plugs that switched in that poll.

It's a single Node.js 24 process written in TypeScript (Node runs it directly, no build step) with one dependency, [matter.js](https://github.com/matter-js/matter.js/tree/v0.18.1). Deye Cloud is the only required cloud service; Telegram is optional.

## Quick start (Docker Desktop on a Mac)

1. Copy `.env.example` to `.env`, run `chmod 600 .env`, and fill it in (see [Deye setup](#deye-setup) and [Configuration](#configuration)).
2. Pair the plugs ([Pair EcoFlow plugs](#pair-ecoflow-plugs)), or copy an existing `matter-data/` folder into the project.
3. In `.env`, set `DOCKER_NETWORK_MODE=bridge` and list each plug's address. Reserve those addresses in your router:
   ```dotenv
   MATTER_NODE_IPV4_ADDRESSES=1=192.168.1.40:5540,2=192.168.1.41:5540
   ```
4. Allow Docker Desktop under **System Settings → Privacy & Security → Local Network**.
5. Start it and watch the logs:
   ```sh
   docker compose up -d --build
   docker compose logs -f orchestrator
   ```

On first start the container copies `matter-data/controller` into its Docker volume. Look for `Imported saved Matter controller data`.

| Task | Command |
| --- | --- |
| Apply code changes | `docker compose up -d --build` |
| Apply `.env` changes | `docker compose up -d --force-recreate` |
| Stop | `docker compose down`. Never use `down -v`: it deletes the volume with the Matter credentials. |
| Check health | `docker compose ps` |

On Linux you can use `DOCKER_NETWORK_MODE=host` instead. That gives the container mDNS discovery, so you can pair plugs from inside it.

For an always-on Mac, turn on **Prevent automatic sleeping** and **Start up automatically after a power failure** (System Settings → Energy). Also set Docker Desktop to start when you sign in.

## Deye setup

1. Create an app in the [DeyeCloud Developer Portal](https://developer.deyecloud.com/api). Put the regional API origin, App ID, App Secret, and your Deye account email and password in `.env`.
2. Set `DEYE_DEVICE_SN` to the inverter's serial number.
3. Find the grid voltage keys. In the [API docs](https://eu1-developer.deyecloud.com/v2/api-docs), call `POST /v1.0/device/latest` with:
   ```json
   {"deviceList":["YOUR_INVERTER_SERIAL"],"deviceType":"INVERTER"}
   ```
   Copy the exact `key` of the grid **input** voltage from `deviceDataList[].dataList` into `DEYE_GRID_VOLTAGE_KEYS`. For three-phase, list every monitored phase.
4. Check the thresholds against real readings with the grid present and absent. The defaults (`180` V on, `20` V off) suit a 230 V grid.

## Pair EcoFlow plugs

Pairing needs the controller on the same LAN as the plugs. On a Mac, run it natively. Docker Desktop can't discover plugs that are waiting to be paired.

1. Add each plug to Wi-Fi in the EcoFlow app first. Existing app and Matter registrations are kept.
2. Pick a stable decimal ID per plug (e.g. `1,2`) and put them in `MATTER_NODE_IDS`.
3. Open the pairing window for **one** plug:
   - New plug: hold the button about 3 s until the LED flashes blue, then use the code on its Matter label.
   - Already paired elsewhere: get a sharing code from that controller. In Apple Home: **Accessory Settings → Turn On Pairing Mode → Copy Code**.
4. Set `MATTER_PAIRING=<node-id>:<manual-code>` (or `<node-id>:MT:<QR-payload>`) and run:
   ```sh
   npm ci
   MATTER_STORAGE_PATH="$PWD/matter-data" npm start
   ```
   Wait for `Matter node … commissioned`.
5. Clear `MATTER_PAIRING` and repeat for the next plug.

Run only **one** controller per Matter store at a time. Stop the Docker container before running natively, and the other way round.

## Matter data and moving hosts

`matter-data/` holds the fabric credentials and plug identities. Keep it private, never commit it, and copy it only as a whole folder while the controller is stopped.

Docker uses two copies:

- The **named volume** (`/data` in the container) is the live store.
- Your local **`./matter-data/`** is mounted read-only as a backup. It's imported only when the volume is empty.

To move the controller to another host, stop it, copy the project, `.env`, and `matter-data/`, then run `docker compose up -d --build`. Keep `MATTER_STORAGE_PATH=/data/matter` and leave `MATTER_PAIRING` empty.

If the container started without the backup and logs `node is not commissioned`, check that `matter-data/controller/` exists. Then set `MATTER_STORAGE_PATH=/data/matter-restored` and rebuild. That imports into a fresh path and keeps the old store.

After pairing a plug from inside Docker, back up the volume. The archive contains the credentials, so keep it as private as `matter-data/`:

```sh
docker run --rm -v deye-ecoflow-plug-orchestrator_matter-data:/data -v "$PWD":/out \
  node:24-bookworm-slim tar czf /out/matter-volume-backup.tgz -C /data matter
```

## Health check

The service never stops on its own. Docker marks it **unhealthy** only when one of these happens for 3 polls in a row:

- Deye rejects the login (e.g. the password or app secret changed).
- A plug doesn't answer over Matter (e.g. its IP address changed). A plug that answers with an error doesn't count.

Plugs are checked only when the grid state is known. The log shows one `Unhealthy: …` line when a problem starts and one `Recovered: …` line when it clears. The status returns to healthy by itself.

## Telegram notifications

The service can post to a Telegram channel whenever it switches plugs:

```text
🔴 Grid OFF:
 - Main Bedroom 🔴
 - Kitchen 🔴
```

Plugs are named with `MATTER_NODE_NAMES` (e.g. `1=Main Bedroom,2=Kitchen`). Unnamed plugs appear as `Matter node <id>`.

Each poll sends at most one message, listing only the plugs that switched in that poll; polls where nothing changes stay silent. Plugs normally switch together, so an outage gives one 🔴 message and its end one 🟢 message. A plug that switches in a later poll (for example after it was unreachable, or after someone toggled it by hand) gets its own message. Messages are sent after switching, so a Telegram outage never delays plug control. A failed message is logged as a warning and not retried.

1. In Telegram, message [@BotFather](https://t.me/BotFather), send `/newbot`, and copy the bot token.
2. Create a channel and add the bot as an **administrator** with permission to post messages.
3. Find the chat ID:
   - Public channel: its username, e.g. `@my_plug_alerts`.
   - Private channel: post any message in the channel, then open `https://api.telegram.org/bot<TOKEN>/getUpdates` in a browser and copy `"chat":{"id":-100…}` from the `channel_post`.
4. Set `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` in `.env`, then run `docker compose up -d --force-recreate`.

Keep the bot token private, like the other secrets in `.env`.

## Configuration

Set these in `.env` (see `.env.example`). The container also runs with `TZ=Europe/Kyiv`, so log timestamps are local time.

| Variable | Purpose |
| --- | --- |
| `DEYE_API_URL` | Regional Deye API origin (HTTPS). |
| `DEYE_APP_ID`, `DEYE_APP_SECRET` | Developer app credentials. |
| `DEYE_EMAIL`, `DEYE_PASSWORD` | Deye account. In `.env`, single-quote passwords that contain `$`. |
| `DEYE_DEVICE_SN` | Inverter serial number. |
| `DEYE_GRID_VOLTAGE_KEYS` | Comma-separated grid voltage keys. |
| `GRID_ON_MIN_VOLTS`, `GRID_OFF_MAX_VOLTS` | Voltage thresholds (e.g. `180`, `20`). |
| `POLL_INTERVAL_SECONDS` | Polling interval (e.g. `300`). |
| `TELEMETRY_MAX_AGE_SECONDS` | Readings older than this are `UNKNOWN` (e.g. `600`). |
| `REQUEST_TIMEOUT_SECONDS` | Timeout per Deye or Telegram request (e.g. `15`). |
| `MATTER_NODE_IDS` | Comma-separated plug node IDs. |
| `MATTER_NODE_NAMES` | Optional plug names for Telegram: `id=name,...`. |
| `MATTER_PAIRING` | Optional, one plug to pair at startup: `id:code`. |
| `MATTER_NODE_IPV4_ADDRESSES` | Plug addresses for Docker Desktop: `id=IPv4:port,...`. |
| `DOCKER_NETWORK_MODE` | `bridge` on Docker Desktop, `host` on Linux. |
| `MATTER_STORAGE_PATH` | Absolute path to the Matter store (`/data/matter` in Docker). |
| `MATTER_COMMISSIONING_TIMEOUT_SECONDS` | Pairing discovery timeout. |
| `MATTER_OPERATION_TIMEOUT_SECONDS` | Deadline for each plug read and command. |
| `MATTER_MDNS_NETWORK_INTERFACE` | Optional network interface for mDNS on multi-interface hosts. |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | Optional Telegram notifications when plugs switch. Set both or neither. |
| `LOG_LEVEL` | `INFO`, `WARN`, or `ERROR`. |

## Limits

- Outage detection needs the Deye logger, internet, router, Mac and plugs to stay powered. If the logger or internet goes down during an outage, the state is `UNKNOWN` and the plugs stay as they are.
- Pairing needs a plug that is already on Wi-Fi (Bluetooth-only pairing isn't supported). The controller checks the setup code and the device's cryptographic credentials. It doesn't query the public certification ledger, so revoked devices aren't detected.

## Development

```sh
npm ci
npm run typecheck  # tsc, strict
npm test           # config, Deye, Telegram, orchestration, health, and Matter tests (no network)
npm run lint
```
