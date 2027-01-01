# Building a 21ID mini-app from this starter

A phone-first app that runs inside 21ID (and Telegram). Copy its patterns; rename "ideas" to your
own thing. No framework, no npm packages: TypeScript, one stylesheet, `@21id/app`.

```bash
21id init my-app --template starter && cd my-app
21id dev        # local portal, fake student, real database and key-value store
21id deploy     # publishes the build and keeps the source with the version
```

## Files

| File | What |
| --- | --- |
| `21id.json` | slug, app id, static folder, server entry, scopes, schedules |
| `public/index.html` | the shell: top bar, `<main>`, bottom tabs, sheet, toast |
| `public/main.ts` | opening and sign-in, state, routes (`#home`, `#list`, `#idea/1`, `#new`, `#me`), screens |
| `public/ui.ts` | `h`, `button`, `state`, `skeleton`, `segmented`, `toast`, `openSheet` |
| `public/icons.ts` | inline lucide icons |
| `public/style.css` | colour tokens for both themes, then components |
| `public/icon.svg` | app icon: a rounded square with one simple line symbol |
| `src/server.ts` | `/api/*`: database, key-value store, input checks |

## Screen patterns

- **Shell.** Top bar: app icon (or Back on a detail screen), title, menu button. Bottom glass bar
  with 3 or 4 tabs, icon plus short label; the current one has `aria-current`. Content scrolls under
  both, so `<main>` has matching top and bottom padding.
- **Home.** One hero card with the student's name, a row of up to three real numbers, the latest
  items. Never invent numbers or fill the screen with decoration.
- **List.** A segmented filter, then one card of rows: colour dot, title, one line of meta, chevron.
  The whole row is the link.
- **Detail.** Back button, one card (chip, title, author and date, text), then full-width actions.
  A destructive action asks first, in the slide-up sheet, and says what will happen.
- **Form.** Labels above fields, one primary button at the end. Check on submit, show the message
  next to the field and focus it; disable the button and say what is happening while sending.
- **States.** Every screen has all of them: skeleton while loading, `state()` with a next step when
  empty, `state()` with "Try again" when loading failed, a toast after an action.
- **Menu.** Secondary actions go into the sheet (`openSheet`), not into more buttons on screen.

## Look and motion

- Change colours only through the tokens at the top of `style.css`, in both theme blocks. One accent.
  Text contrast at least 4.5:1.
- Theme: the choice (auto, light, dark) is kept in the key-value store; auto follows `theme()` from
  the SDK, which is what 21ID sent at launch.
- Safe areas: use `--safe-top`, `--safe-bottom` and friends. They take the larger of
  `env(safe-area-inset-*)` and `launch().safeArea`.
- Targets at least 44 px, inputs at least 16 px text, no horizontal scroll at 320 px.
- Motion is short and explains something: screens rise in (350 ms), the sheet slides up, pressed
  things shrink a little. Animate `transform` and `opacity` only; `prefers-reduced-motion` turns it
  all off.
- Plain, short, friendly text. No emoji, no hype.

## Data and safety

- `open()` starts the app for anyone. Call `app.signIn()` from a button, when an action needs the
  student; call your own API with `app.fetch`, which never starts a sign-in by itself.
- On the server call `handleSession` first, then `session(request)`. Take the student from the
  session, never from the request body, and never send another student's `sub` to the browser.
- Check every input again on the server: type, length, allowed values.
- Database: shared content, always `?` parameters, schema changes only as new `db.migrate` entries.
  Put `AND sub = ?` into every change of a student's own row.
- Key-value store: small per-student preferences (saved items, theme) and caches with a `ttl`.
- Show text people typed with `textContent` (what `h()` does), never `innerHTML`.
- Ask only for the scopes you use (`scopes` in `21id.json`). Extra data: `api21` and `school21` in
  `@21id/app/server`.
- Secrets: `21id secrets set NAME`, read with `secrets.require("NAME")`; never put one in `public/`.
