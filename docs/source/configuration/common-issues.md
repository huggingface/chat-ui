# Common Issues

## 403: You don't have access to this conversation

This usually happens when running Chat UI over HTTP without proper cookie configuration.

**Recommended:** Set up a reverse proxy (NGINX, Caddy) to handle HTTPS.

**Alternative:** If you must run over HTTP, set the following env var:

```ini
COOKIE_SECURE=false
```

This automatically sets `COOKIE_SAMESITE` to `lax`, which is the correct value for HTTP deployments.

Also ensure `PUBLIC_ORIGIN` matches your actual URL:

```ini
PUBLIC_ORIGIN=http://localhost:5173
```

## Models not loading

If models aren't appearing in the UI:

1. Verify `OPENAI_BASE_URL` is correct and accessible
2. Check that `OPENAI_API_KEY` is valid
3. Ensure the endpoint returns models at `${OPENAI_BASE_URL}/models`

`OPENAI_BASE_URL` must point to the OpenAI-compatible API **base**, including its version
path (for example `https://my-host/v1`), not just the origin. Chat UI builds the model
catalog URL by appending `/models` to this value (`src/lib/server/models.ts`), so an
origin-only value such as `https://my-host` makes the discovery request hit
`https://my-host/models` and fail with 404. Do not include `/chat/completions` in
`OPENAI_BASE_URL` — that path is added by the completions client, and appending it here
would also break model discovery.

## Database connection errors

For development, you can skip MongoDB entirely - Chat UI will use an embedded database.

For production, verify:

- `MONGODB_URL` is a valid connection string
- Your IP is whitelisted (for MongoDB Atlas)
- The database user has read/write permissions
