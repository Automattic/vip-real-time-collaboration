# VIP Real-Time Collaboration System Architecture

## Table of Contents

1. [Overview](#1-overview)
2. [Core Components](#2-core-components)
3. [System Workflows](#3-system-workflows)
4. [Data Flow Architecture](#4-data-flow-architecture)
5. [Configuration and Integration](#5-configuration-and-integration)
6. [Development Tools](#6-development-tools)
7. [Performance and Security](#7-performance-and-security)
8. [Glossary](#8-glossary)

## 1. Overview

The VIP Real-Time Collaboration plugin provides real-time collaborative editing capabilities for the WordPress Block Editor (Gutenberg).

### Key Technologies

- **[Y.js (Yjs)](https://docs.yjs.dev/)**: [Conflict-free Replicated Data Types](https://crdt.tech/) (CRDTs) for convergent collaborative state
- **[WebSockets](https://developer.mozilla.org/en-US/docs/Web/API/WebSockets_API)**: Real-time bidirectional communication
- **[JWT Authentication](https://jwt.io/introduction)**: Secure connection tokens
- **WordPress Sync API**: Gutenberg's collaboration and CRDT infrastructure, exposed through `@wordpress/sync`

For the Gutenberg-owned document model, provider API, persistence, awareness, and undo behavior, see Gutenberg's [Real-time collaboration architecture](https://github.com/WordPress/gutenberg/blob/trunk/packages/sync/CODE.md).

### High-Level Architecture

```mermaid
graph TB
    A[WordPress Editor] --> B[Y.js CRDT Provider]
    A --> C[Gutenberg Awareness]
    B --> D[WebSocket Server]
    C --> D
    D --> E[Other Connected Users]
    B --> F[WordPress Persistence]
    G[Authentication API] --> D
```

## 2. Core Components

### 2.1 WordPress Plugin Core

**File**: `vip-real-time-collaboration.php`

- Main plugin entry point and initialization
- Plugin constants, autoloading, and compatibility checks

### 2.2 Front-End Client Architecture

#### Component Overview (`src/`)

```mermaid
graph TB
    A[index.ts] --> B[sync.providers filter]
    A --> C[CollaborationLimitModal]
    B --> D[WebSocketClient]
    D --> E[y-websocket provider]
    D --> F[JWT Authentication]
    D --> G[Shared WebSocket adapter]
    G --> H[Multiplexed transport]
```

#### Key Components

- **Provider registration** (`index.ts`): Replaces Gutenberg's default polling provider through the `sync.providers` filter
- **WebSocket client** (`websocket-client.ts`): Creates authenticated Yjs providers and handles connection status, limits, and retry behavior
- **Shared WebSocket adapter** (`shared-websocket.ts`): Multiplexes all collaboration rooms on a page over one physical WebSocket
- **Connection-limit modal** (`components/collaboration-limit-modal.tsx`): Handles VIP-specific collaborator and connection limit errors
- **Cryptographic utilities** (`utilities/crypto.ts`): Generates client identifiers, with a fallback for non-secure local development
- **Logging System** (`utilities/logger.ts`): Environment-based logging levels for performance monitoring and debugging

Gutenberg owns the editor's CRDT documents, awareness state, persistence, and collaborative UI. This plugin supplies the VIP WebSocket transport and its operational UI.

### 2.3 Back-End PHP Architecture

#### Component Overview (`inc/`)

```mermaid
graph TB
    A[WordPress Plugin] --> B[Settings]
    A --> C[Compatibility]
    A --> D[Assets]
    A --> E[REST API]
    A --> F[Sync Permissions]
    A --> G[Telemetry]
    E --> H[Authentication and telemetry controllers]
```

#### Key Components

- **REST API** (`Api/`): WebSocket authentication endpoints
- **Authentication** (`Auth/`): JWT token generation, WebSocket auth, and sync permissions
- **Assets Management** (`Assets/`): JavaScript loading and configuration injection
- **Compatibility** (`Compatibility/`): Gutenberg and WebSocket configuration requirements
- **Settings** (`Settings/`): Emergency enable/disable control and Gutenberg RTC experiment management
- **Telemetry** (`Telemetry/`): Plugin lifecycle and editor event reporting on supported VIP environments

### 2.4 WebSocket Server

**Location**: `websocket-server/`

- Node.js server with Y.js WebSocket provider integration
- JWT authentication and connection security
- Metrics collection and real-time message routing

Server failures produce one JSON record per line on stderr. Filter on `service: vip-rtc-websocket-server` and `level: error` or `level: fatal`. Each record includes an event name, timestamp, process ID, and error message and stack when available.

HTTP and metrics server error events use `error`. The WebSocket server runs in `noServer` mode and emits no `error` events of its own. Uncaught exceptions and fatal unhandled promise rejections use `fatal`. The logging hooks preserve Node's error handling and exit behavior. An unhandled server error can produce an `error` record followed by a `fatal` record and Node's default crash output. Routine client failures do not produce these records; existing connection metrics remain available.

Structured records omit attached request data and redact the configured authentication secret, JWTs, bearer tokens, and authentication query parameters. This redaction does not change Node's default crash output. JavaScript hooks cannot log a `SIGKILL` or an operating-system out-of-memory kill; inspect container termination events for those failures.

## 3. System Workflows

### 3.1 Connection Establishment

```mermaid
sequenceDiagram
    participant User as User Browser
    participant WP as WordPress Back-End
    participant WS as WebSocket Server
    participant YJS as Y.js Provider

    User->>WP: Load editor page
    WP->>User: Inject configuration and assets
    User->>WP: Request auth token (REST API)
    WP->>User: Return JWT token
    User->>WS: Connect with auth token
    WS->>WS: Verify JWT token
    WS->>User: Connection established
    User->>YJS: Initialize Y.js provider
    YJS->>WS: Sync document state
```

### 3.2 Real-Time Collaboration Flow

```mermaid
sequenceDiagram
    participant U1 as User 1
    participant U2 as User 2
    participant WS as WebSocket Server
    participant YJS as Y.js CRDT

    U1->>YJS: Make content edit
    YJS->>WS: Broadcast operation
    WS->>U2: Forward operation
    U2->>YJS: Apply operation
    YJS->>U2: Update UI

    Note over U1,U2: Awareness updates (cursors, selections)
    U1->>WS: Cursor position update
    WS->>U2: Relay awareness state
    U2->>U2: Render cursor overlay
```

### 3.3 Document Persistence

Gutenberg owns CRDT serialization, restoration, and persistence through Core Data. This plugin does not replace that persistence path; it replaces only the provider that carries live updates between peers. See Gutenberg's [Persistence documentation](https://github.com/WordPress/gutenberg/blob/trunk/packages/sync/CODE.md#persistence).

## 4. Data Flow Architecture

### 4.1 Document Synchronization

- **Gutenberg document model**: Gutenberg owns CRDT state, entity synchronization, persistence, and undo behavior, as described in its [Sync architecture](https://github.com/WordPress/gutenberg/blob/trunk/packages/sync/CODE.md)
- **VIP WebSocket provider**: This plugin replaces Gutenberg's default polling provider with real-time bidirectional communication and exponential backoff for connection retries

### 4.2 Awareness System

Gutenberg manages collaborator presence and awareness UI. The VIP WebSocket provider carries the associated Yjs awareness updates between connected editors. See Gutenberg's [Awareness documentation](https://github.com/WordPress/gutenberg/blob/trunk/packages/sync/CODE.md#awareness).

### 4.3 Authentication Flow

- **JWT Tokens**: Secure WebSocket connections with time-limited tokens
- **Post Permissions**: Post entities require the corresponding `edit_post` permission through the `sync_post` capability
- **Persistence Authorization**: Gutenberg protects `_crdt_document` post meta with an `edit_post` authentication callback in its [collaboration bootstrap](https://github.com/WordPress/gutenberg/blob/trunk/lib/experimental/collaboration/collaboration.php)
- **Extensible Permissions**: Collections and other entity types use the `vip_rtc_entity_sync_check_permission` filter after authentication

## 5. Configuration and Integration

### 5.1 Environment Variables

- `VIP_RTC_WS_URL`: WebSocket server URL
- `VIP_RTC_WS_AUTH_SECRET`: JWT secret for authentication

### 5.2 WordPress Integration Features

- **RTC Experiment**: Enabled by this plugin and controlled from its settings page; Gutenberg defines it in the [experiments registration](https://github.com/WordPress/gutenberg/blob/trunk/lib/experimental/experiments/load.php)
- **WordPress Sync API**: Integrates with [`@wordpress/sync`](https://developer.wordpress.org/block-editor/reference-guides/packages/packages-sync/) using Gutenberg's documented [custom provider interface](https://github.com/WordPress/gutenberg/blob/trunk/packages/sync/CODE.md#custom-providers)
- **Provider replacement**: Uses `sync.providers` to replace Gutenberg's [default HTTP polling provider](https://github.com/WordPress/gutenberg/blob/trunk/packages/sync/src/providers/http-polling/README.md)
- **Site Editor Exclusion**: Gutenberg disables RTC in both Site Editor implementations in its [editor experiment settings](https://github.com/WordPress/gutenberg/blob/trunk/lib/experimental/editor-settings.php)
- **Entity Support**: Gutenberg supplies sync configuration; the VIP provider supports post-type entities and collections

### 5.3 Permission System

- **Custom Capabilities**: Adds `sync_post` capability mapped to `edit_post` permissions
- **Permission Filters**:
  - `vip_rtc_post_sync_check_permission`: Custom post permission logic
  - `vip_rtc_entity_sync_check_permission`: Custom entity permission logic

### 5.4 WordPress Hooks Integration

- **Action Hooks**: `vip_real_time_collaboration_loaded` for extensibility
- **Sync Provider Registration**: Uses the `sync.providers` filter

### 5.5 Multiplexed WebSocket Transport

All rooms in one editor session share a single physical WebSocket, and a small binary protocol (`vip-rtc-multiplex-v1`) routes each room's traffic over it.

This is the only transport. The client opens the socket at `/_ws/vip-rtc` and offers the `vip-rtc-multiplex-v1` subprotocol. The server rejects an upgrade request that does not offer that subprotocol, or that uses another path, with HTTP 400.

Every frame starts with the same prefix (version, type, room name) and ends with a type-specific tail. The room name is the routing key: each frame belongs to exactly one room, and both sides hand its payload to that room's socket and Yjs doc.

![One multiplex frame, byte by byte](media/multiplex-frame.png)

| Message       | Sent by | Meaning                                                                               |
| ------------- | ------- | ------------------------------------------------------------------------------------- |
| `subscribe`   | client  | Join a room; carries a grant that authorizes this room only                           |
| `subscribed`  | server  | The room is joined; room data can now flow                                            |
| `data`        | both    | An unchanged y-websocket message, tagged with its room                                |
| `unsubscribe` | client  | Leave a room; the connection stays open                                               |
| `room_closed` | server  | The server closed one room (`4004` terminal, `4005` retryable, `4007` document reset) |

Room failures stay scoped to the room: a `4004`, `4005` or `4007` close stops or retries that room while sibling rooms keep syncing. Connection-scoped closes (for example `4001` token rotation) affect every room and restore them over one replacement socket.

## 6. Development Tools

### 6.1 Y.js Inspector (`yjs-inspector/`)

- Visual debugging tool for Y.js documents
- Connection monitoring and state inspection
- Development and testing support

### 6.2 Build System

- **Webpack**: Asset compilation and bundling
- **TypeScript**: Type-safe development

## 7. Performance and Security

### 7.1 Performance Optimizations

- **Efficient Serialization**: Yjs uses binary updates for synchronization
- **Connection Pooling**: Multiplexing shares one physical WebSocket across all rooms on a page
- **Connection Resilience**: Exponential backoff for WebSocket reconnection attempts
- **Memory Management**: Cleanup of awareness states on disconnect

### 7.2 Security Model

- **WordPress Authentication**: Leverages WordPress user system
- **JWT Tokens**: Secure, time-limited connection tokens
- **Permission Validation**: The plugin requires `edit_post` permission before issuing post-entity tokens, and Gutenberg protects persisted CRDT post meta with the same permission
- **Connection Isolation**: Users can only access authorized documents
- **Client Identifiers**: Uses `crypto.randomUUID()` in secure contexts, with a UUID fallback for non-secure local development

## 8. Glossary

- **CRDT**: Conflict-free Replicated Data Types - data structures that automatically resolve conflicts
- **Y.js**: JavaScript CRDT implementation for collaborative applications
- **JWT**: JSON Web Tokens - secure method for transmitting information between parties
- **WebSocket**: Protocol for full-duplex communication over a single TCP connection
- **Awareness**: Real-time information about user presence and activity in collaborative editing

## Document reset

A Yjs document keeps a record of each deleted item, so a room that stays open for a long time grows even when the post does not. A large document is slow for the server to encode and to send. The document reset is the last-resort fix: the server replaces the large document with a clean copy, and each tab in the room reloads.

The server measures a post document each time it has applied about 256 KiB of updates to it. It resets the room when all of these are true:

1. The encoded document is at least `VIP_RTC_WS_MAX_DOCUMENT_MB`.
2. The server did not check this room in the last `VIP_RTC_WS_DOCUMENT_RESET_COOLDOWN_SECONDS`.
3. The encoded document is at least 2 times the size of its clean copy. A post that is large because of its content is thus not reset, because a reset would not make it smaller.

The reset has three steps. The WebSocket server does all of them. WordPress and Gutenberg have no part in it.

1. **Close.** The server sends `room_closed` with code `4007` to each client in the room. Each tab stops syncing that room and shows a dialog with "Copy Post Content" and "Reload" buttons. The tab keeps its document as it was, so the person can copy text that had not yet reached the server.
2. **Clean.** The server replaces each top-level value of the document (for example the list of blocks) with a new copy of that value. Yjs then drops the edit records inside the old values. The content does not change.
3. **Hold.** The server keeps the clean document in memory for `VIP_RTC_WS_DOCUMENT_RESET_HOLD_SECONDS`. The first tab that joins the room again gets it.

```
server -> each tab    room_closed { room: "site-1/postType/post-21", code: 4007 }
server                clean the document, hold the result          2,966 KB -> 451 KB
tab                   dialog: "Reload required"
tab (after reload)    loads the post and its saved document from WordPress, joins the room
server -> tab         the clean document, with each edit that reached the server before the reset
tab (next save)       writes the clean document to WordPress
```

The clean document is not a new Yjs document. It is the large document with one more edit. That is why nothing has to keep old copies out: the copy that WordPress saved is the large document, and it merges into the clean document and adds nothing. A reloaded tab sends only what the clean document does not have.

A tab that holds the document from before the reset must not join the room again. The room would drop text that the tab has not yet sent, and the undo history of the tab would stop working. A tab that was connected at the reset got `4007` and does not join again. A tab that was not connected at that time, for example on a laptop that was asleep, gets `4007` when it joins: the server remembers for one day which page loads were in the room before the reset. Each page load has its own client ID in its tokens, and a reload makes a new one.

What is kept and what is not:

- Each edit that reached the server before the reset is kept, also when it was not saved.
- Text that a tab typed and had not yet sent is not in the clean document. It is still in that tab, and the person can copy it from the dialog.
- If no tab joins the room during the hold time, or if the server restarts in that time, a tab that reloads starts from the last saved version of the post. The document is then large again until the next reset.
- The undo history of each tab is gone after the reload.
- Until a tab saves the post, WordPress has the large document. A tab that opens the post alone after that time can get the reload dialog directly after it opens the post.

| Server variable                              | Default | Description                                                                 |
| -------------------------------------------- | ------- | --------------------------------------------------------------------------- |
| `VIP_RTC_WS_MAX_DOCUMENT_MB`                 | `0`     | Size at which a room is reset. With `0` the server only measures.           |
| `VIP_RTC_WS_DOCUMENT_RESET_COOLDOWN_SECONDS` | `600`   | Minimum time between two checks of the same large document.                 |
| `VIP_RTC_WS_DOCUMENT_RESET_HOLD_SECONDS`     | `1800`  | Time for which the server holds the clean document of a room that it reset. |

| Metric                                                             | Description                                                             |
| ------------------------------------------------------------------ | ----------------------------------------------------------------------- |
| `wpvip_rtc_document_bytes`                                         | Encoded size of each measured document                                  |
| `wpvip_rtc_document_size_ratio`                                    | Encoded size divided by the size of the clean copy, for large documents |
| `wpvip_rtc_document_resets_total`                                  | Number of resets                                                        |
| `wpvip_rtc_document_reset_bytes`                                   | Encoded size of each document that was reset                            |
| `wpvip_rtc_document_reset_connections`                             | Number of connections that each reset closed                            |
| `wpvip_rtc_room_connections_closed_total{reason="document_reset"}` | Room connections closed by a reset, and joins refused after it          |

The server also writes a `document_reset` log line with the room, the sizes, and the number of connections.

The code is in `websocket-server/document-reset.ts` (measure, clean, hold) and `websocket-server/room-visitors.ts` (page loads from before a reset).

The browser test `tests/e2e/specs/document-reset.spec.ts` needs a server with a small limit. It is skipped without `VIP_RTC_WS_MAX_DOCUMENT_MB`:

```sh
# WebSocket server
VIP_RTC_WS_MAX_DOCUMENT_MB=0.03 VIP_RTC_WS_DOCUMENT_RESET_COOLDOWN_SECONDS=5 npm run dev:websocket-server

# Test
VIP_RTC_WS_MAX_DOCUMENT_MB=0.03 npm run test:e2e -- tests/e2e/specs/document-reset.spec.ts
```
