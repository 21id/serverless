# @21id/app

SDK for 21ID mini-apps. It is not on npm: `21id init` copies it into your project as
`vendor/21id-app`, and `package.json` points at that folder.

Full guide: [docs.21id.uz](https://docs.21id.uz/en/cli-sdk/sdk).

## Browser: `@21id/app/client`

```ts
open<U>(options?: { scope?: string; resume?: boolean }): Promise<App<U>>
// App<U>: visitor: { id }, user: U | null, signIn({ reason? }), signOut(), fetch(path, init?), onUser((user) => void)
connect<U>(options?: { scope?: string }): Promise<{ user: U; fetch(path: string, init?: RequestInit): Promise<Response> } | null>
launch(options?: { timeout?: number }): Promise<{ data: string; theme: "light" | "dark"; lang: string; safeArea } | null>
theme(): "light" | "dark"
close(): void
imageBase64(source: Blob | HTMLCanvasElement | OffscreenCanvas): Promise<string>   // the `image` of a message, within 700000 characters
openLink(url: string): void   // https only
onBack(handler: () => void): { setCanGoBack(canGoBack: boolean): void; destroy(): void }   // Telegram's Back button
signIn(options: { clientId: string; redirectUri?: string; scope?: string; prompt?: "consent"; issuer?: string; fetch? }): Promise<{ accessToken: string; idToken?: string; scope: string } | null>
```

### Open without sign-in

```ts
const app = await open({ resume: true });
render(app.user); // null for a visitor
button.onclick = async () => {
  sessionStorage.setItem("draft", input.value); // signIn() may leave the page
  if (await app.signIn({ reason: "Your name goes on the note" })) await send();
};
```

- `open()` never shows a consent screen and never leaves the page; only `signIn()` does. `resume: true` signs in a student who has already agreed to the app's permissions, showing nothing.
- `signIn()` resolves to null when the student declines, or when the page is leaving for sign-in on a direct visit. After the return `open()` has the student in `app.user`.
- `app.fetch` sends the session when there is one and `x-21id-visitor` always. Let public routes answer without a session.
- `app.visitor.id` is random, per app and browser. It is not the account and anyone can send any value.
- On today's platform the student is signed in as soon as the app opens inside 21ID, and `visitor(request)` on the server is null: the platform does not pass the header on yet. Opening as a visitor inside 21ID is coming soon. `21id dev` plays both: tick "New 21ID" on its page.
- `connect()` is unchanged: use it when the whole app needs the student.

On a direct visit `connect()` and `open()` keeps the app session of the tab in `sessionStorage` until it expires (12 hours at most), so a reload needs no sign-in. It ends when the student signs out of 21ID or removes the app.

21ID remembers for up to 30 days what the student allowed, including permissions they left off. A button that turns one on must pass `prompt: "consent"` to `signIn`.

`signIn` does not validate the ID token. Verify it on a server before trusting it.

## Widgets: `@21id/app/widget`

```ts
connectWidget<T>(): Promise<Widget<T>>
// Widget<T>: size, theme, lang, demo, onData((data: T, at: string) => void),
// onError((code: string) => void), onChange(() => void), refresh(), open(path?: string)
```

## Server: `@21id/app/server`

```ts
handleSession(request: Request): Promise<Response | null>   // answers /api/21id/session; call first
session(request: Request): Promise<{ token: string; user: User } | null>   // null for a visitor
visitor(request: Request): string | null   // the anonymous id of open().fetch; never proof of anything
verifyLaunch(data: string, options?: { appId?; issuer?; keysUrl?; keys?; now?; fetch? }): Promise<LaunchClaims>   // throws LaunchError

db.query<T>(sql: string, params?: SqlValue[]): Promise<{ rows: T[]; changes: number; lastInsertRowid: number }>
db.batch<T>(statements: { sql: string; params?: SqlValue[] }[]): Promise<QueryResult<T>[]>   // one transaction
db.migrate(migrations: { id: string; sql: string | string[] }[]): Promise<{ applied: string[] }>

kv.get<T>(key: string): Promise<T | null>
kv.set(key: string, value: unknown, options?: { ttl?: number }): Promise<void>   // ttl in seconds
kv.delete(key: string): Promise<void>
kv.list(options?: { prefix?: string; limit?: number; after?: string }): Promise<{ keys: string[]; cursor: string | null }>

api21<T>(method: Api21Method, session: Session | null, params?: object): Promise<T>   // null: Api21Error unauthenticated (401)
school21<T>(method: School21OwnMethod, session: Session | null, params?: object): Promise<T>
school21<T>(method: School21AllMethod, session: Session | null, params?: object): Promise<T>   // needs school:students:read

secrets.get(name: string): string | undefined
secrets.require(name: string): string
log.info(...args) / log.warn(...args) / log.error(...args)   // shown by `21id logs`
```

- `Api21Method`: `me`, `contacts`, `communities`, `card`, `directory.search`, `messages.send`,
  `moderated.submit`, `moderated.mine`, `moderated.received`, `moderated.guess`, `moderated.wall`,
  `moderated.admin_list`, `moderated.admin_update`, `moderated.admin_delete`, `moderated.admin_decide` (global administrators only) (admin-granted
  `messages:moderated`; every message is approved by an administrator before delivery). `moderated.submit` also answers
  `sender_paused` (403) and, after repeated `audience_empty`, `rate_limited` (429). `moderated.mine`
  leaves `recipients` and `delivered` out for a single-student audience.
- `messages.send` and `moderated.submit` take an optional `image` (base64 JPEG, PNG or WebP). `messages.send`
  then needs the admin-granted `messages:images` too.
- The session `user` has `account_type` (`adm` or `sup`) for 21ID staff; it is absent or null for students
  and grants no rights.
- `School21OwnMethod`: `profile`, `projects`, `points`, `xpHistory`, `skills`, `coalition`, `badges`
  (`school:read`), `logtime` (`school:logtime:read`), `feedback` (`school:feedback:read`).
- Parameter and result types: `MessageSend`, `MessageSent`, `Moderated*`, `XpHistory`, `ProjectGraph`, `Logtime`, `Feedback`.
- `School21AllMethod`: `campuses`, `campusStudents`, `student`, `studentProjects`, `studentPoints`,
  `studentXpHistory`, `studentCoalition`, `projects.graph`, `project`.
- Failed runtime calls throw `RpcError` with `code`, `message`, `status` and `retryAfter`. Calling own data for a visitor throws `Api21Error`, a kind of `RpcError`, without a runtime call.
- `db`, `kv`, `api21`, `school21` and the session functions need the runtime of `21id dev` or of
  21ID hosting; `verifyLaunch` works on any server.
