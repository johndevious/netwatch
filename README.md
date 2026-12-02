# Netwatch

Network monitor with a live server diagram. No dependencies and no build step — Node 18+ and `node server.js`.

## Run

```bash
node server.js
```

Then open <http://localhost:3000>. The page receives state over SSE, so it updates without a reload.

Environment overrides:

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | HTTP port |
| `HOST` | `0.0.0.0` | Bind address |
| `MODE` | config `mode` | `demo` or `live` |
| `CONFIG` | `network.json` | Config file path |
| `JOURNAL` | `netwatch.journal.json` next to the config | Journal path |

## Configuration

`network.json` holds the title, mode, poll interval, timeout and the node list. The diagram lays itself out from `tier` and `parent`, so the config is the whole topology.

```json
{
  "title": "Home Lab",
  "mode": "demo",
  "pollMs": 5000,
  "timeoutMs": 3000,
  "nodes": [
    { "id": "fw", "name": "edge-fw", "kind": "firewall", "tier": 1, "detail": "OPNsense" },
    {
      "id": "nas",
      "name": "nas-01",
      "kind": "storage",
      "tier": 2,
      "parent": "fw",
      "check": { "type": "snmp", "host": "192.168.1.20", "community": "public", "slowMs": 60 }
    }
  ]
}
```

A node without `check` is drawn but not monitored, which is how routers and switches that only carry the diagram are represented.

### Check types

| `type` | Fields | Online when |
| --- | --- | --- |
| `tcp` | `host`, `port` | the TCP connection opens |
| `http` | `url` | the response status is below 400 |
| `ping` | `host` | one ICMP echo reply arrives |
| `snmp` | `host`, `port` (`161`), `community` (`public`), `version` (`2c` or `1`) | a GET for `sysUpTime` and `sysName` returns |

Every check accepts `slowMs`, the latency above which the host is shown as degraded instead of online. It defaults to 90 ms in `network.json`; hosts added from the dashboard get 120 ms (tcp, ping), 150 ms (http) or 200 ms (snmp).

A failed check is retried once after 300 ms before a host is reported offline, so a single dropped packet does not raise an alarm. The cost is that a real outage is reported about one timeout later.

`ping` shells out to the system `ping`. Inside a container that needs `CAP_NET_RAW`:

```bash
docker run --cap-add=NET_RAW -p 3000:3000 netwatch
```

## Demo vs live mode

- `"mode": "demo"` simulates every check, so the dashboard can be explored without touching real devices. Per-node knobs live under `check.demo`: `base` sets typical latency in ms, `outage` simulates an outage window in seconds, and `sysName` fills in the SNMP name.
- `"mode": "live"` runs the real TCP, HTTP, ping and SNMP checks against the configured addresses.

`MODE=live node server.js` overrides the file for a one-off run. Hosts added or removed from the dashboard are written back to `network.json`, so the file stays the source of truth in both modes.

## Journal

Per-host uptime counters, the last status and latency, and the event log are saved to `netwatch.journal.json` (next to the config, or wherever `JOURNAL` points) and restored on the next start.

- Writes are debounced to once every 5 s and go through a temp file plus rename, so an interrupted write cannot leave a half-written journal.
- The journal is flushed on `SIGINT`/`SIGTERM`; a `kill -9` can lose up to the last 5 s.
- Latency sparkline history is kept in memory only and starts empty after a restart.
- An unreadable journal is reported on stderr and ignored, and the server starts with a clean slate. Delete the file for the same effect.

The file is ignored by git.
