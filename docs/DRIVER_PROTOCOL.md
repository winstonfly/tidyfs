# TidyFS Storage Driver Protocol (`TSP v1`)

> **Build a `tidyfs` storage plugin in any language (Go, Rust, Python, TypeScript, etc.) in ~100 lines of code.**

Once your driver implements the 8 core JSON-RPC 2.0 methods below over `stdin`/`stdout`, it automatically inherits the entire `tidyfs` platform:
- Claude Code-style interactive TUI & inline Diff approval
- Local SQLite Shadow FS & <2ms fuzzy `find`
- 0-token declarative `tidyfs.yaml` rules & AI `/distill`
- Zero hard-deletes & one-command `undo` rollback
- Background `watch` daemon & MCP server

---

## 1. Transport

- **Process model**: `tidyfs` spawns the driver command as a child process.
- **Framing**: Newline-delimited JSON (**NDJSON**), one JSON-RPC 2.0 message per line (`\n`) over `stdin` (requests from host) and `stdout` (responses from driver).
- **Logging**: Drivers MUST write diagnostic logs only to `stderr`, never `stdout`.

### Request format (Host → Driver)
```json
{"jsonrpc":"2.0","id":1,"method":"fs.list","params":{"ignoreTrash":true}}
```

### Success response (Driver → Host)
```json
{"jsonrpc":"2.0","id":1,"result":{"nodes":[...]}}
```

### Error response (Driver → Host)
```json
{"jsonrpc":"2.0","id":1,"error":{"code":-32000,"message":"Rate limited by upstream"}}
```

---

## 2. Core Methods (Required)

### 2.1 `driver.handshake`
Called once immediately after process startup with user-supplied `config` from `~/.tidyfs/config.yaml`.

- **Params**: `{ "config": { ... } }`
- **Result**:
```json
{
  "protocolVersion": "1.0",
  "name": "tidyfs-driver-115",
  "version": "0.1.0",
  "storeId": "115:0",
  "root": "115://0",
  "capabilities": {
    "idBased": true,
    "batchMove": true,
    "instantUpload": true,
    "serverSideMove": true
  }
}
```

### 2.2 `fs.list`
Recursively lists all files and directories under the driver's configured root.

- **Params**: `{ "computeSha1": false, "ignoreTrash": true }`
- **Result**: `{ "nodes": [ FileNode, ... ] }`
- `FileNode`:
```json
{
  "nodeId": "fid_12345",
  "parentId": "/",
  "relPath": "/Movies/sample.mkv",
  "name": "sample.mkv",
  "size": 1048576,
  "sha1": "",
  "isDir": false,
  "modTime": "2026-12-13T00:00:00.000Z"
}
```

### 2.3 `fs.mkdir`
Creates a single directory under `parentId`. Must be idempotent if the directory already exists (`existed: true`).

- **Params**: `{ "parentId": "/", "name": "Movies" }`
- **Result**: `{ "nodeId": "cid_999", "existed": false }`

### 2.4 `fs.move`
Moves `nodeId` into `dstParentId`, optionally renaming it to `newName`.

- **Params**: `{ "nodeId": "fid_123", "dstParentId": "cid_999", "newName": "Clean.mkv" }`
- **Result**: `{ "nodeId": "fid_123" }`

### 2.5 `fs.rename`
Renames `nodeId` in place.

- **Params**: `{ "nodeId": "fid_123", "newName": "Renamed.mkv" }`
- **Result**: `{ "nodeId": "fid_123" }`

### 2.6 `fs.put`
Writes a file under `parentId`. `dataBase64` carries base64-encoded bytes.

- **Params**: `{ "parentId": "cid_999", "name": "movie.nfo", "dataBase64": "PD94bWw..." }`
- **Result**: `{ "nodeId": "fid_456" }`

### 2.7 `fs.remove`
Deletes a file or empty directory (invoked only during `undo` or explicit `gc` inside `.tidyfs_trash`). Must succeed silently if the node does not exist.

- **Params**: `{ "nodeId": "fid_456" }`
- **Result**: `{ "ok": true }`

### 2.8 `fs.exists`
Checks whether `nodeId` currently exists.

- **Params**: `{ "nodeId": "fid_123" }`
- **Result**: `{ "exists": true }`

---

## 3. Optional Acceleration Methods

- `fs.batch_move`: `{ "nodeIds": ["fid_1", "fid_2"], "dstParentId": "cid_999" }` → `{ "ok": true }`
- `fs.rapid_upload`: `{ "parentId": "cid_999", "name": "movie.mkv", "size": 12345, "sha1": "...", "preSha1": "..." }` → `{ "instant": true, "fileId": "fid_789" }`

---

## 4. Configuring a Driver (`~/.tidyfs/config.yaml`)

```yaml
remotes:
  my115:
    driver: tidyfs-driver-115          # Executable in PATH or absolute path
    args: ["--serve"]                  # Optional CLI args
    config:
      token: "${TIDYFS_115_TOKEN}"     # Supports ${ENV_VAR} expansion
      root_cid: "0"
```

Then use the alias directly:
```bash
tidyfs scan my115:
tidyfs sync /local/movies my115: --organize media
```

---

## 5. Verifying Your Driver (Conformance Test Harness)

Run the built-in black-box conformance suite against any driver executable:

```bash
tidyfs driver test "node ./examples/driver-local-node/driver.mjs" --config '{"root":"/tmp/driver-test"}'
```

If all checks pass (`handshake → mkdir → put → exists → list → rename → move → remove`), your driver is 100% compatible with `tidyfs`.
