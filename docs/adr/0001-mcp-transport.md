# 0001: A plain JSON-RPC handler instead of the MCP SDK transport

Date: 2026-11-16 · Status: accepted

## Decision

`POST /mcp` is a small stateless JSON-RPC handler (`src/mcp.ts`) that answers `initialize`, `ping`, `tools/list` and `tools/call` with `application/json`. It doesn't use `@modelcontextprotocol/sdk`.

## Why

- Switchboard needs four methods, no sessions, no server-sent events and no server-to-client requests. That is about 60 lines.
- The handler runs unchanged on Workers and Node.js, with no Workers-specific transport risk to test.
- It removes a dependency and its transitive tree from a security-sensitive server.

## Checked

- The handler negotiates protocol versions `2025-11-25`, `2025-06-18` and `2025-03-26`.
- Notifications get `202 Accepted` with no body. `GET` and `DELETE /mcp` answer `405`, as the Streamable HTTP spec allows for a server without a stream.
- The scripted sign-in in `scripts/smoke.ts`, which follows the same steps as Claude's connector flow, ran end to end against the deployed Worker.

## Revisit when

A feature needs server-to-client messages, such as sampling, elicitation or progress notifications.
