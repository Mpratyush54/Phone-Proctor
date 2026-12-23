# Desktop app spec: network lock and hotspot checks

This spec is for the Rust/Tauri candidate desktop app and its privileged service. The server side is already built: `server/src/network.ts`, the policy flags `network_lock_required` and `hotspot_required`, and the review items. See `docs/managed-desktop.md` ("Network lock (Windows)") and `docs/detection-limits.md`.

## 0. Implementation (Phase 2: `desktop/crates/pp-netlock`)

One crate serves Windows, Linux and macOS. The policy, the IPC, the lease, re-resolution and the tamper logic are OS-independent and unit-tested (`service.rs`, `client.rs`); only the firewall, the transport and the system facts differ (`platform/`).

| | Windows | Linux | macOS |
|---|---|---|---|
| Rules | WFP filters in a dynamic session, own provider + max-weight sublayer (§1) | one nftables table `inet phoneproctor_netlock` (output, input, forward), replaced atomically | stateless pf anchor `com.apple/250.PhoneProctorNetLock` (the stock `/etc/pf.conf` evaluates `com.apple/*`), `pfctl -E`/`-X` token, state table flushed |
| DNS | port 53 to the system resolvers, only for `svchost.exe` (DNS Client) | port 53 to the upstream resolvers, only for the `systemd-resolve` user when its stub is the only resolver | port 53 to the system resolvers |
| Service | `netlock-service.exe --service`, LocalSystem, automatic, restart on failure, depends on BFE | `netlock-service --run` under systemd (`ExecStartPre`/`ExecStopPost` `--release`, `Restart=always`) | launchd daemon (`--run`) |
| Channel | `\\.\pipe\PhoneProctorNetLock`, first instance owned by the service, remote clients rejected | `/run/phone-proctor/netlock.sock` | `/var/run/phone-proctor/netlock.sock` |
| Who is served | `GetNamedPipeClientProcessId` → image path must be the app installed beside the service; Authenticode required when the service itself is signed | `SO_PEERCRED` pid → `/proc/<pid>/exe` | `LOCAL_PEERPID` → `proc_pidpath` |
| App checks the service | `GetNamedPipeServerProcessId` → image must be `netlock-service.exe` beside the app | peer uid 0 | peer uid 0 |
| Installed by | NSIS hooks (`src-tauri/installer/netlock-hooks.nsh`, `tauri.netlock.conf.json`) | `.deb` postinst/prerm | `--install` from MDM or a pkg (the `.dmg` has no install hook) |
| Tested | AWS Windows Server 2022 | AWS Ubuntu 24.04 | compile-checked only |

Binary: `netlock-service[.exe] --service | --run | --release | --install | --uninstall`. On Windows it is a GUI-subsystem program, so neither the service nor the installer hooks open a console window. Every start runs `--release` first, before it accepts anyone.

Differences from the text below, decided while building:
- **Existing connections.** No `ALE_FLOW_ESTABLISHED` filter: WFP re-authorizes existing flows at the ALE connect/recv-accept layers when filters change, so a connection opened before the lock (to a host now blocked) stops (verified on AWS). Linux matches addresses on every packet (no `ct state` accept); macOS flushes pf's state table.
- **Pipe access.** Interactive users get `0x12018b` (read/write data, attributes, synchronize), not `GRGW`: on a pipe `FILE_APPEND_DATA` means "create another instance", which would let a user stand up a fake service on the same name. The app opens the pipe with exactly those rights.
- **Tamper detection** is a 5-second check of the rules (no `FwpmFilterSubscribeChanges0`), plus a 30-second `status` from the app. Filters added *inside* the lock's sublayer are deleted and the rules re-applied; new hard permits (`FWPM_FILTER_FLAG_CLEAR_ACTION_RIGHT`) elsewhere on the lock's layers are reported (`foreign_filters`). The app does not query the Service Control Manager: a closed pipe or 15 s without a reply is `service_stopped`.
- **Media addresses.** The media publisher (`pp-media`) reports the grant's LiveKit URL before it connects, then, from WebRTC stats, the remote ICE candidate addresses and the TURN servers of its relay candidates (every 5 s for the first minute, then every 30 s, on change). The app passes them as `update_endpoints` (`media`, `media_ips`: public unicast IP literals only, `ice`: TURN/STUN URLs; never a wildcard; `pp_netlock::endpoints::media_spec`). Endpoints reported before the exam starts are part of the engage. Each addition is journaled as NETWORK_LOCK `engaged`/`endpoints_updated`. The service resolves every name itself; an address a name stops returning stays allowed for 10 minutes. LAN addresses are never added this way: a self-hosted LiveKit node is reached at its URL host, which is allowed on every port.
- **What the lock drops in a full exam (WFP drop audit, events 5152/5157, AWS Windows Server 2022, lockdown + live media + lock).** From the app, only two kinds of traffic were dropped:
  - the first LiveKit signalling connects, in the few milliseconds between the engage and the publisher's `endpoints_updated` (the publisher reports the LiveKit URL as it starts, which is when the exam starts). The SDK retried and media was published 0.2 s later;
  - ICE checks towards candidates the call does not use: a public STUN server, and the LiveKit node's public IPv4 (TURN, 3478) and IPv6 (7882) addresses, while the working pair was the node's URL host.

  Nothing on the way back from an interruption was dropped: after an invigilator's resume, the new media token, the LiveKit rejoin and the media went through within 0.3 s.
- **Development runs.** A development deployment reports `unavailable`/`development` only when the service is missing; with the service installed it locks like any other run (that is how the e2e exercises it).

Extra protocol (§2): `{"op":"network_status"}` returns the hotspot facts read with the service's privileges (`detail: {wifi, hotspot_peers, rx_bytes, tx_bytes}`). Events: `released` (`heartbeat_lost`, `service_stopping`, `shutdown`), `tampered` (`filters_removed`, `rules_modified`, `foreign_filters`, `interface_added`, `routes_changed`) with a `detail` object, and `intact` when a deviation went away. The app's NETWORK_LOCK event carries those facts as `observations`; a lift it did not ask for during the exam is reported `tampered` (`service_stopped`, `heartbeat_lost`, `not_engaged`).

## 1. WFP filters (service "Phone-Proctor Network Lock", `PhoneProctorNetLock`)

The service runs as LocalSystem and starts automatically.

**Session and container**
- Open the engine with `FwpmEngineOpen0` and `FWPM_SESSION_FLAG_DYNAMIC`. Windows then deletes every filter when the handle closes or the process dies.
- Add one provider and one sublayer, both with fixed GUIDs and maximum weight, in a single `FwpmTransactionBegin0` / `Commit0`.

**Permit filters (weight 15)**
- **Loopback:** `FWPM_CONDITION_FLAGS` with `FWP_CONDITION_FLAG_IS_LOOPBACK`, on `ALE_AUTH_CONNECT_V4/V6` and `ALE_AUTH_RECV_ACCEPT_V4/V6`.
- **DHCP:** UDP 68→67 and DHCPv6 546→547.
- **Allow-list:** the resolved IPs of these hosts:
  - the API origin host,
  - the gateway host,
  - the LiveKit URL host from the media token response,
  - any LiveKit ICE/TURN servers.

  Match `FWPM_CONDITION_IP_REMOTE_ADDRESS`, and the port where the URL fixes one, on `ALE_AUTH_CONNECT`, for both TCP and UDP. LiveKit media uses UDP to the same server addresses, so allow any remote port to those IPs.
- **DNS:** UDP/TCP 53, only to the system resolvers (the DNS server list from `GetAdaptersAddresses`).
  - Preferred: allow it only for `dnscache` (svchost), using `FWPM_CONDITION_ALE_APP_ID` from `FwpmGetAppIdFromFileName0`.
  - Fallback: allow port 53 to those resolvers for all apps. Other apps can then resolve names but still can't connect.

**Block filters (weight 0)**
- Block everything else on `ALE_AUTH_CONNECT_V4/V6`, `ALE_AUTH_RECV_ACCEPT_V4/V6` and `ALE_FLOW_ESTABLISHED`.

**Keeping the allow-list current**
- Re-resolve the allow-list hosts every 60 s and whenever the app sends new endpoints.
- Swap the permit filters in one transaction: add the new ones before deleting the old.

**Release and recovery**
- Release deletes every filter in the sublayer in one transaction, then closes the engine.
- `PhoneProctorNetLock.exe --release` removes any persistent provider, sublayer and filters even when the service isn't running. This, together with `sc stop "PhoneProctorNetLock"`, is the documented manual recovery.
- The installer runs `--release` on install, upgrade and uninstall.
- At every boot the service cleans up before it accepts clients.

## 2. Named pipe between app and service

**Pipe and access**
- Pipe name: `\\.\pipe\PhoneProctorNetLock`.
- Security descriptor: SYSTEM gets full control, interactive users (IU) get read/write, network logons (NU) are denied. Set `PIPE_REJECT_REMOTE_CLIENTS`.
- The service checks the client with `GetNamedPipeClientProcessId`. It verifies the image path is the installed exam app and that the app is Authenticode-signed.

**Messages:** newline-delimited JSON, one connection per app run.

App → service:
- `{"v":1,"op":"hello","app_pid":N}`
- `{"op":"engage","session_id":"…","allow":{"origins":["https://exam.example"],"gateway":"wss://exam.example/agent","media":"wss://lk.example","ice":["turn:…"]}}`
- `{"op":"update_endpoints", …}`
- `{"op":"release","reason":"pause|end|kick|exit"}`
- `{"op":"heartbeat","seq":n}`, every 5 s
- `{"op":"status"}`

Service → app:
- `{"ok":true,"state":"ready|engaged|released","filters":n,"endpoints":n}`
- `{"ok":false,"state":"failed","error":"wfp_0x…"}`

Events (service → app, sent unprompted):
- `{"event":"released","reason":"heartbeat_lost|app_exit|service_stopping|shutdown"}`
- `{"event":"tampered","reason":"filters_removed"}`

## 3. Release paths

| Trigger | Who releases |
|---|---|
| Pause, end or kick (the exam leaves IN_EXAM) | App sends `release`. It re-engages on resume. |
| App closes normally | App sends `release`; the pipe closing also triggers release. |
| App crashes or is killed | Service: the process handle is signalled, or the pipe breaks. |
| No heartbeat for 15 s | Service |
| Service stopped | Service; the dynamic session also drops the filters. |
| Service crashes | Windows drops the filters with the dynamic session. |
| Shutdown (PRESHUTDOWN / SHUTDOWN) | Service |
| Next boot | Service runs `--release` cleanup first. |

## 4. Tamper detection

**Service side**
- Every 5 s, re-enumerate the sublayer with `FwpmFilterCreateEnumHandle0`. If filters are missing, report `tampered` / `filters_removed` and add them back.
- Subscribe with `FwpmFilterSubscribeChanges0` to be told about filter changes.

**App side**
- While the exam runs, a broken pipe or no reply for 15 s means `tampered` / `service_stopped` or `heartbeat_lost`.
- Query the service's status through the Service Control Manager every 30 s.

## 5. Events the app writes to its journal

These go through the same path as INTEGRITY_HINT, with high priority:

```json
{"event_type":"NETWORK_LOCK","state":"ready|engaged|released|failed|tampered|unavailable","available":true,
 "reason":"pause|end|kick|exit|crash|heartbeat_lost|service_stopped|filters_removed|shutdown|boot|service_missing|unsupported_os|development|pipe_denied|wfp_error_<code>",
 "filters":0,"endpoints":0,"observed_at":0}
```

- Send `ready` or `unavailable` when the app connects and before the exam starts.
- After that, send every change, plus a keep-alive every 60 s while the exam runs.
- In `--development`, report `unavailable` with reason `development`.

If the lock is required but unavailable, the app shows the same message as the server's refusal: `NETWORK_LOCK_UNAVAILABLE` / `NOT_ON_HOTSPOT`, HTTP 409.

## 6. Hotspot checks (only when `hotspot_required`)

**Data sources**
- **Wi-Fi:** `WlanOpenHandle`, `WlanEnumInterfaces` and `WlanQueryInterface(wlan_intf_opcode_current_connection)` give the SSID, BSSID and whether it's connected. Do not parse `netsh` output, because it changes with the system language.
- **Gateway:** `GetBestRoute2` or `GetAdaptersAddresses`, for the Wi-Fi interface.
- **Devices:** `GetIpNetTable2`, limited to that interface and subnet. Leave out the gateway, the laptop itself, broadcast and multicast addresses, and unreachable, stale or permanent entries.
- **Traffic:** deltas of `GetIfEntry2` `InOctets` / `OutOctets`.

**Reporting:** every 15 s on change, plus a keep-alive every 60 s.

```json
{"event_type":"NETWORK_STATUS","wifi":{"connected":true,"ssid":"…","bssid":"aa:bb:…","gateway":"192.168.43.1"},
 "hotspot_peers":0,"traffic":{"tx_kbps":0,"rx_kbps":0},"observed_at":0}
```

The server hashes or drops the raw values. This needs the candidate's integrity consent, so the consent wording must cover these network checks.

**Phone side** (not built yet): the phone sends `POST /api/v1/sessions/{id}/phone-network` with `{tethering, ssid?, bssid?}` when its state changes, and at least every 5 minutes.
