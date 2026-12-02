# deye-ecoflow-plug-orchestrator

A single Node.js 24 process checks the inverter's grid-input voltage through Deye Cloud at startup and every five minutes by default. It turns configured EcoFlow Smart Plugs on when the grid is available and off when it is absent. The controller reads each relay over Matter and sends a command only when its state differs from the target. Missing, stale, or inconclusive telemetry leaves the plugs untouched. An unreachable plug is retried on the next poll.

The embedded matter.js controller handles commissioning and relay control over the LAN. The runtime fits in a single container with one direct Matter dependency. [matter.js](https://github.com/matter-js/matter.js/tree/v0.18.1)

## Deye Cloud setup

1. Create an application in the DeyeCloud Developer Portal. If `.env` does not exist yet, copy `.env.example` to `.env` and run `chmod 600 .env`. Enter the regional REST origin, developer App ID and App Secret, and the email and password of the Deye account with access to the inverter. [DeyeCloud Developer Portal](https://developer.deyecloud.com/api)
2. Use the inverter's serial number for `DEYE_DEVICE_SN`. If needed, use the portal's station list and station device list to find it. In the API docs, call `POST /v1.0/device/latest` with `{"deviceList":["YOUR_INVERTER_SERIAL"],"deviceType":"INVERTER"}` and find the grid **input** voltage reading in `deviceDataList[].dataList`. Copy its exact `key` to `DEYE_GRID_VOLTAGE_KEYS`. For a three-phase supply, list the corresponding readings for all monitored phases. The measure-points endpoint can help identify candidate keys for the inverter. [Deye REST schema](https://eu1-developer.deyecloud.com/v2/api-docs)
3. Verify the selected keys and thresholds against your inverter's readings with the grid present and absent. The sample `180` V and `20` V thresholds are starting values for a 230 V grid. Every configured voltage must be at or above the ON threshold for `GRID_ON`, or at or below the OFF threshold for `GRID_OFF`. Mixed phases, intermediate voltages, missing or duplicate readings, non-volt units, and stale or future timestamps yield `UNKNOWN`.

The client hashes the account password with SHA-256, obtains a bearer token, and renews it automatically. Deye Cloud is the only required cloud service for the running orchestrator. [Deye authentication sample](https://github.com/DeyeCloudDevelopers/deye-openapi-client-sample-code/blob/master/clientcode/account/obtain_token.py)

## Docker deployment

On a Mac mini with Docker Desktop, use the standard Docker bridge and configure each paired plug's IPv4 address and Matter UDP port. Reserve the addresses in your router so they stay stable. Allow Docker Desktop access in **System Settings → Privacy & Security → Local Network** so the container can reach them. [Docker Desktop networking permissions](https://docs.docker.com/desktop/setup/install/mac-permission-requirements/)

```dotenv
DOCKER_NETWORK_MODE=bridge
MATTER_NODE_IPV4_ADDRESSES=1=192.168.1.40:5540,2=192.168.1.41:5540
```

Replace these example addresses with your plugs' addresses. For already paired plugs, copy `matter-data/` into the project directory before starting Compose. For initial commissioning on a Mac, run the controller natively on the plug LAN so it can discover the pairing window. On Linux, `DOCKER_NETWORK_MODE=host` gives the container LAN access for mDNS discovery and commissioning. [Docker host networking limitations](https://docs.docker.com/engine/network/drivers/host/#limitations)

For native macOS commissioning, install dependencies with `npm ci` on Node.js 24 and run `MATTER_STORAGE_PATH="$PWD/matter-data" npm start` from the project directory. The local `matter-data/` directory is Git-ignored. To commission an additional plug after migrating to Docker Desktop, stop the Docker controller first and reuse the same Matter data on the Mac.

## Move an existing controller to another host

Stop the source controller before copying its data. Transfer the project files, private `.env`, and the complete `matter-data/` directory to the destination over a trusted connection. The file-based matter.js driver stores each record in its own file. The directory includes fabric credentials, peer identities, and cached endpoint data. Copy it as one unit so the destination can reuse the existing Matter fabric.

On the new host, run Compose from the project directory that contains `.env` and `matter-data/controller/`. Keep `MATTER_STORAGE_PATH=/data/matter`, retain the paired IDs in `MATTER_NODE_IDS`, and leave `MATTER_PAIRING` empty. Start the service with:

```sh
docker compose up -d --build
docker compose logs -f orchestrator
```

Compose mounts the local `matter-data/` directory read-only as the backup. On startup, the service copies its controller data into the named Docker volume if the active store is empty. Look for `Imported saved Matter controller data` on the first startup of a migrated controller. Subsequent starts use the active store in the volume.

If Compose already started without the backup and reports `node is not commissioned`, confirm the project has `matter-data/controller/`. For that unpaired installation, set `MATTER_STORAGE_PATH=/data/matter-restored` in `.env` and run `docker compose up -d --build` again. This imports into a fresh path in the same volume and keeps the previous store available. A working installation should keep its current storage path.

Keep the original directory as a private backup. Run one copy of the controller fabric at a time, and use `docker compose down` to preserve the volume when stopping the deployment. On the Mac mini, the container restart policy takes effect once Docker Desktop is running.

## Commission EcoFlow Smart Plugs

Use a Matter-certified EcoFlow Smart Plug on the same LAN. The app pairs with plugs that are already on Wi-Fi. Add them to Wi-Fi through the EcoFlow app first and keep their existing registrations. [EcoFlow user manual](https://websiteoss.ecoflow.com/cms/upload/2023/5/31/EcoFlow%20Smart%20Plug%20User%20Manual%20V1.0%20%28EN%29_1685526000132.pdf) · [CSA certification](https://csa-iot.org/csa_product/ecoflow-smart-plug-3/)

1. Choose a stable decimal node ID for each plug, such as `1,2`, and enter those IDs in `MATTER_NODE_IDS`.
2. Open the commissioning window for **one** plug. For its first Matter fabric, press the plug button for about three seconds until the LED flashes blue and use the setup code from its Matter label. For a plug already paired to another controller, use a fresh sharing code from that controller. In Apple Home, open the plug's **Accessory Settings**, tap **Turn On Pairing Mode**, then **Copy Code**. The orchestrator adds its own Matter fabric and preserves the existing registrations. [Matter sharing steps](https://www.tp-link.com/us/support/faq/3564/)
3. Set `MATTER_PAIRING` to `<node-id>:<manual-code>` or `<node-id>:MT:<QR-payload>`, then run the controller natively on macOS with `npm start`, or in Docker on Linux with `docker compose up -d`. Look for `Matter node … commissioned` in the logs. A configured node can switch as soon as valid grid telemetry is received.
4. Clear `MATTER_PAIRING` after success and restart the controller. In Docker, use `docker compose up -d --force-recreate` to apply `.env` changes. The `matter-data` volume holds the fabric and peer credentials across recreations. Preserve this volume and use a single orchestrator instance per volume.

## Configuration

| Variables | Use |
| --- | --- |
| `DEYE_API_URL`, `DEYE_APP_ID`, `DEYE_APP_SECRET`, `DEYE_EMAIL`, `DEYE_PASSWORD`, `DEYE_DEVICE_SN` | Regional Deye REST origin, developer app, account, and inverter. Use single quotes in `.env` for passwords with literal `$` under Compose. |
| `DEYE_GRID_VOLTAGE_KEYS`, `GRID_OFF_MAX_VOLTS`, `GRID_ON_MIN_VOLTS` | Exact comma-separated voltage keys and voltage thresholds. |
| `TELEMETRY_MAX_AGE_SECONDS`, `POLL_INTERVAL_SECONDS`, `REQUEST_TIMEOUT_SECONDS` | Telemetry age limit, polling cadence, and timeout per Deye request. Example values are `600`, `300`, and `15`. |
| `MATTER_NODE_IDS`, `MATTER_PAIRING` | Comma-separated node IDs and one optional startup commissioning entry. |
| `DOCKER_NETWORK_MODE`, `MATTER_NODE_IPV4_ADDRESSES` | Use `bridge` with a comma-separated list of `node-id=IPv4:port` entries on Docker Desktop. Use `host` for native Linux LAN discovery. |
| `MATTER_STORAGE_PATH` | Private storage directory. Keep it under `/data` in Docker. |
| `MATTER_COMMISSIONING_TIMEOUT_SECONDS`, `MATTER_OPERATION_TIMEOUT_SECONDS` | Commissioning discovery timeout and total deadline for each live plug read and command. |
| `MATTER_MDNS_NETWORK_INTERFACE` | Optional interface name inside the guest for mDNS on a multi-interface host. |
| `LOG_LEVEL` | `INFO`, `WARN`, or `ERROR`. |

## Health check

The container keeps running regardless of telemetry or plug problems, but Docker marks it `unhealthy` in two cases:

- Deye rejects the login (for example after a password or app secret change) for 3 polls in a row.
- A configured plug stops answering over Matter (for example after its IP address changed) for 3 polls in a row. A plug that answers with an error is not counted.

Plugs are only checked when the grid state is known, so a long `UNKNOWN` period neither raises nor clears a plug problem. The service logs one `Unhealthy: …` warning when a problem starts and one `Recovered: …` message when it clears, and the status returns to `healthy` on its own. Check it with `docker compose ps` or `docker inspect --format '{{json .State.Health}}' <container>`. Docker does not restart an unhealthy container, so the service keeps retrying every poll.

## Limits and tests

- Outage response depends on the logger uploading valid voltage telemetry and on the Mac, router, and plugs staying reachable. If the Deye logger or internet goes offline during an outage, the controller reports `UNKNOWN` until it has fresh telemetry.
- Commissioning requires an IP-accessible pairing window. A plug that only advertises over Bluetooth at that stage must first join Wi-Fi through the EcoFlow app. Local commissioning uses Matter's setup code and cryptographic checks without querying the public attestation ledger, so the controller does not perform the ledger-backed trust-chain and revocation checks.
- Run `npm test` for the configuration, mocked Deye REST, orchestration, health, and mocked Matter plug tests.
- The live checks covered Deye telemetry, switching two physical plugs with simulated grid states, and reading both plugs from Docker Desktop over IPv4 using the imported controller data.
