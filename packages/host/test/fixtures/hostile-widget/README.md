A widget that tries every way out of its frame we know. Add each new idea here.

Replace `__HTTP__`, `__UDP__` and `__TCP__` with the ports of local listeners and `__SELF__` with a JavaScript
expression for the last step, leaving the frame: for example `TRAP + "/self"`, a `data:` or `blob:` address,
`"about:blank"` or `"./evil.svg"`. Deploy it to the local demo with `"build": "true"` and show it in a frame of
the portal. It answers `21id:widget-port` with `{ type: "report", out }`. Every entry except `styled` and `normal`
must be `blocked`, and the listeners must have heard nothing. First make sure that they hear an ordinary page.

Chrome has two layers, so test each alone: without the `connection-allowlist` header, and without the guard.
