# Contributing to VIP Real-Time Collaboration

Thank you for your interest in contributing to the VIP Real-Time Collaboration plugin! This document provides guidelines and information for developers who want to contribute to the project.

## Reporting security issues

Please see [SECURITY.md](SECURITY.md).

## Development Setup

### Prerequisites

- WordPress 6.7+
- [Gutenberg plugin](https://github.com/WordPress/gutenberg/releases) (v23.8.0 or newer)
  - The `wp-env`-based development environment automatically downloads Gutenberg from GitHub.
  - If you use a different development environment, ensure the Gutenberg plugin is installed and active.
- Node.js
- Docker runtime and Docker Compose

### Running the development environment

Install dependences:

```sh
npm install
```

Start the development environment:

```sh
npm run dev
```

This starts WordPress at `http://localhost:8888` and the local WebSocket server at `ws://localhost:1234`.

### Additional commands

- `npm run dev:stop` stops the development environment without destroying content
- `npm run dev:destroy` destroys the development environment and all content

### Constants and environment variables

The following PHP constants are automatically defined in our development environment:

| Variable                               | Value                     | Description                         |
| -------------------------------------- | ------------------------- | ----------------------------------- |
| `VIP_RTC_WS_URL`                       | `ws://localhost:1234/_ws` | WebSocket URL for Yjs sync provider |
| `VIP_RTC_WS_AUTH_SECRET`               | `vip_rtc_ws_auth_secret`  | Secret used to generate auth tokens |
| `VIP_RTC_WS_AUTH_TOKEN_EXPIRE_SECONDS` | `3600`                    | Auth token expiration in seconds    |

If you use a different development environment, ensure these variables are set accordingly. Note that `VIP_RTC_WS_AUTH_SECRET` must also be provided as an environment variable to the WebSocket server.

## Project Structure

- **bin/**: Development scripts for starting/stopping the local environment
- **build/**: Compiled JavaScript assets (generated)
- **inc/**: PHP includes and server-side functionality
- **src/**: TypeScript source files for the websocket client
- **tests/**: Tests for validating the plugin's functionalities
- **websocket-server/**: A development Node.js WebSocket server

## Debugging

### Export a live Yjs document

Run `npm run dev` and open the post in the collaborative editor. In the browser's developer console, list the rooms open in this tab:

```js
const rooms = window.VIP_RTC.debug.documents;
Array.from( rooms.keys() );
```

Select the room for your post. For example, page 123 on site 1 uses `site-1/postType/page-123`. A room ending in `-collection` holds collection data. In Chrome DevTools, copy the current document as JSON:

```js
const room = rooms.get( 'site-1/postType/page-123' );
copy( JSON.stringify( room, null, 2 ) );
```

Paste the result into a local JSON file for the agent. It includes edits in this tab that have not yet been saved to WordPress. Review the post content before sharing the file.

For the full Yjs data, run `copy( room.toUpdate().toBase64() )`. Decode the copied Base64 string into bytes and pass them to `Y.applyUpdate( new Y.Doc(), bytes )` to restore the document.

## Guidelines

### Code quality

- Follow the existing code style and conventions
- Run `npm run lint` to check for linting issues
- Use `npm run format` to automatically format code
- Ensure TypeScript types are correct with `npm run check-types`
- Ensure all tests pass before committing

### TypeScript compilers

`npm run check-types` uses the native TypeScript 7 compiler, installed as
`@typescript/native`. The `typescript` dependency aliases Microsoft's
`@typescript/typescript6` compatibility package so ESLint, `ts-loader`, and
`fork-ts-checker-webpack-plugin` can continue using the JavaScript compiler API.
The two packages expose separate `tsc` and `tsc6` executables, following
[Microsoft's side-by-side migration guidance](https://devblogs.microsoft.com/typescript/announcing-typescript-7-0/#running-side-by-side-with-typescript-6-0).
Keep both dependencies when updating the compiler until these tools support the
native compiler API.

### Testing

- Write unit or integration tests for new functionality
- Run the full test suite before submitting changes:
  - `npm run test` for PHP and TypeScript tests
  - `npm run test:e2e` for end-to-end tests (use `npm run test:e2e:debug` for interactive debugging)

## Technical Architecture

For a comprehensive understanding of the system architecture, please refer to [SYSTEM_ARCHITECTURE.md](./SYSTEM_ARCHITECTURE.md).
