# Desktop app spec: Windows network lock and hotspot checks

This spec is for the Rust/Tauri candidate desktop app and its Windows service. The server side is already built: `server/src/network.ts`, the policy flags `network_lock_required` and `hotspot_required`, and the review items. See `docs/managed-desktop.md` ("Network lock (Windows)") and `docs/detection-limits.md`.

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
