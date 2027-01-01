# @21id/host

Runs the hosted mini-apps: the deploy API, the apps' pages and servers, their databases and widgets.
Setup and operation: [deploy/README.md](../../deploy/README.md).

## Internal routes

For web-app's server only, with `Authorization: Bearer <HOST_INTERNAL_TOKEN>`.

| Method, path | Does |
| --- | --- |
| `GET /internal/domains` | Verified custom domains |
| `GET /internal/apps/{id}/deployments`, `logs`, `usage`; `POST .../rollback`, `widget` | What an owner reads or undoes, and widget data |
| `DELETE /internal/apps/{id}` | Erases everything the host holds for the app |

### `DELETE /internal/apps/{id}`

`{id}` is the app's UUID in lower case. Call it when an app is withdrawn or its owner's account is deleted.

| Answer | Meaning |
| --- | --- |
| `204` | Erased, now or before. Also for an app that never deployed. |
| `401 invalid_token` | Missing or wrong internal token |
| `404` | The path is not an app id |
| `500 erase_failed` | Not everything is gone yet. Repeat the request; the host also retries every minute and at startup. |

Errors are `{"error": {"code": "...", "message": "..."}}`.

The app is closed first: its addresses and widgets answer 404, its containers and schedules stop, and
deploys, secrets and rollbacks answer `410 app_erased`, also a deploy that was uploading at that
moment. Then all versions (approved widget versions too), source, secrets, SQL and KV data and logs
are removed. Only `_erased/<id>` stays, with the id and the time: the id can never be used again, so
call this only for an app that will not come back.

Not covered: backups (see [deploy/README.md](../../deploy/README.md#erased-apps)), logs of Docker and
Caddy, certificates for custom domains, and data an app sent elsewhere. web-app should stop listing
the app; the host ignores it either way.

## Compatibility dates

`src/compatibility.ts` lists the platform changes an app opts into with `compatibility_date` and
`compatibility_flags` in `21id.json`; web-app keeps the same list in `web21/compatibility.py`. Both are
stored with each release and come back with a rollback. Ask `has(release, "<flag>")`, nothing else.

- `optional_sign_in` (2027-01-01): the app opens without sign-in, and its server gets `x-21id-visitor`.
- `streaming_answers` (2027-01-01): a `text/event-stream` answer is passed on as it is written, up to
  120 seconds and 5 MB. Headers must come within 10 seconds, like every other answer. At most 10 per app
  and 40 in all, apart from ordinary calls.

`POST /ai/chat/completions` and `GET /ai/models` on the internal port pass AI calls of app servers on to
web-app. The key is `<container token>.<student session>`.
